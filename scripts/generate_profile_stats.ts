
/**
 * GitHub profile publisher. Node.js 24+ executes this TypeScript natively.
 * Only public, owned repository metadata is published.
 * No dependencies, visitor tracking, or private repo enumeration.
 */
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Repo = {
  name: string; private: boolean; fork: boolean; archived: boolean;
  language: string | null; pushed_at: string | null; created_at: string;
  stargazers_count: number; forks_count: number; description: string | null;
  html_url: string; owner: { login: string };
};

export type Account = {
  public_repos: number;
  followers: number;
};

type Snapshot = {
  date: string; publicRepos: number; originalProjects: number; recentProjects: number;
  stars: number; forks: number; followers: number | null; languages: [string, number][];
  languageTotal: number; recent: Repo[]; eligibleProjects: string[]; source?: string;
};

type Requester = (path: string) => Promise<unknown>;

const DAY = 86400000;
const today = () => new Date().toISOString().slice(0, 10);

const shift = (date: string, days: number) =>
  new Date(Date.parse(date + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);

const n = (value: number | null) =>
  value === null ? '—' : value.toLocaleString('en-US');

const clean = (value: string) =>
  value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

const xml = (value: string) =>
  clean(value).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;'
  }[c]!));

const md = (value: string) =>
  clean(value).replace(/[\r\n]+/g, ' ').replace(/[\\|`*_{}\[\]()<>]/g, c => '\\' + c);

const cut = (s: string, length: number) =>
  [...s].length > length ? [...s].slice(0, length - 1).join('') + '…' : s;

const prettyDate = (value: string) =>
  new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'medium',
    timeZone: 'UTC'
  }).format(new Date(value + 'T00:00:00Z'));

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error('Invalid GitHub count');
  }
  return value;
}

function validLogin(owner: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner)) {
    throw new Error('Invalid GitHub username');
  }
}

class ApiError extends Error {
  status: number;

  constructor(status: number) {
    super('GitHub API status ' + status);
    this.status = status;
  }
}

async function api(path: string, token?: string): Promise<unknown> {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('Invalid API path');
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch('https://api.github.com' + path, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'rishabh-profile-typescript',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        signal: AbortSignal.timeout(25000),
      });

      if (!response.ok) throw new ApiError(response.status);

      return await response.json();
    } catch (error) {
      if (
        attempt === 2 ||
        (error instanceof ApiError && error.status !== 429 && error.status < 500)
      ) {
        throw error;
      }

      await new Promise(res => setTimeout(res, 1000 * 2 ** attempt));
    }
  }

  throw new Error('GitHub API unavailable');
}

function publicRequester(token?: string): Requester {
  let currentToken = token;

  return async path => {
    try {
      return await api(path, currentToken);
    } catch (error) {
      if (
        currentToken &&
        error instanceof ApiError &&
        [401, 403].includes(error.status)
      ) {
        currentToken = undefined;
        return api(path);
      }

      throw error;
    }
  };
}

async function collectPublicOnce(
  owner: string,
  request: Requester
): Promise<{ account: Account; repos: Repo[] }> {
  validLogin(owner);

  const profile = await request(
    '/users/' + encodeURIComponent(owner)
  ) as Account;

  count(profile.public_repos);
  count(profile.followers);

  const repos = new Map<string, Repo>();

  for (let page = 1; ; page++) {
    const batch = await request(
      '/users/' + encodeURIComponent(owner) +
      '/repos?type=owner&sort=full_name&direction=asc&per_page=100&page=' + page
    );

    if (!Array.isArray(batch)) {
      throw new Error('Invalid repository response');
    }

    for (const r of batch as Repo[]) {
      if (
        r.private !== false ||
        r.owner?.login?.toLowerCase() !== owner.toLowerCase()
      ) continue;

      if (
        typeof r.name !== 'string' ||
        !/^[A-Za-z0-9._-]+$/.test(r.name)
      ) {
        throw new Error('Invalid repository name');
      }

      count(r.stargazers_count);
      count(r.forks_count);

      repos.set(r.name.toLowerCase(), r);
    }

    if (batch.length < 100) break;
  }

  // A partial response should not overwrite a complete snapshot.
  if (repos.size !== profile.public_repos) {
    throw new Error(
      'Repository inventory changed during pagination; retry on next refresh.'
    );
  }

  return {
    account: profile,
    repos: [...repos.values()]
  };
}

export async function collectPublic(
  owner: string,
  request: Requester
): Promise<{ account: Account; repos: Repo[] }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await collectPublicOnce(owner, request);
    } catch (error) {
      if (
        attempt >= 2 ||
        !(error instanceof Error) ||
        !error.message.includes('inventory changed')
      ) {
        throw error;
      }
    }
  }
}

export function summarize(
  owner: string,
  account: Account,
  repos: Repo[],
  date: string,
  source?: string
): Snapshot {
  const publicRepos = repos.filter(
    r => r.private === false &&
      r.owner.login.toLowerCase() === owner.toLowerCase()
  );

  const projects = publicRepos.filter(
    r => !r.fork &&
      !r.archived &&
      r.name.toLowerCase() !== owner.toLowerCase()
  );

  const languageCounts = new Map<string, number>();

  for (const r of projects) {
    if (r.language) {
      languageCounts.set(
        r.language,
        (languageCounts.get(r.language) ?? 0) + 1
      );
    }
  }

  const languages = [...languageCounts].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  );

  const recent = projects
    .filter(r => r.pushed_at)
    .sort((a, b) =>
      (b.pushed_at ?? '').localeCompare(a.pushed_at ?? '') ||
      a.name.localeCompare(b.name)
    )
    .slice(0, 5);

  return {
    date,
    publicRepos: count(account.public_repos),
    originalProjects: projects.length,
    recentProjects: projects.filter(
      r => r.pushed_at &&
        r.pushed_at.slice(0, 10) >= shift(date, -89)
    ).length,
    stars: publicRepos.reduce(
      (sum, r) => sum + count(r.stargazers_count), 0
    ),
    forks: publicRepos.reduce(
      (sum, r) => sum + count(r.forks_count), 0
    ),
    followers: count(account.followers),
    languages,
    languageTotal: languages.reduce(
      (sum, [, v]) => sum + v, 0
    ),
    recent,
    eligibleProjects: projects.map(r => r.name),
    source,
  };
}

const THEMES = {
  light: {
    bg: '#F7F8FC',
    panel: '#FFFFFF',
    ink: '#25324A',
    muted: '#52627A',
    line: '#D0D9E7',
    track: '#E2E8F0',
    teal: '#216C70',
    blue: '#3A538E',
    warm: '#865438',
    tint: '#E6F1EE'
  },
  dark: {
    bg: '#212D40',
    panel: '#28374D',
    ink: '#EDF1F8',
    muted: '#B8C6DA',
    line: '#43556F',
    track: '#3A4B63',
    teal: '#9BD2CA',
    blue: '#B7C9F0',
    warm: '#E6BEA5',
    tint: '#2B494D'
  },
};

type Theme = typeof THEMES.light;

class Canvas {
  parts: string[];
  theme: Theme;

  constructor(theme: Theme, height: number, title: string, desc: string) {
    this.theme = theme;

    this.parts = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="920" height="' + height +
        '" viewBox="0 0 920 ' + height +
        '" role="img" aria-labelledby="title desc">',
      '<title id="title">' + xml(title) +
        '</title><desc id="desc">' + xml(desc) + '</desc>',
    ];

    this.rect(1, 1, 918, height - 2, theme.bg, 22, theme.line);
  }

  rect(
    x: number,
    y: number,
    w: number,
    h: number,
    fill: string,
    rx = 11,
    stroke?: string
  ) {
    this.parts.push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"${stroke ? ' stroke="' + stroke + '"' : ''}/>`
    );
  }

  text(
    x: number,
    y: number,
    value: string,
    size = 16,
    fill = this.theme.ink,
    weight = 400,
    anchor = 'start'
  ) {
    this.parts.push(
      `<text x="${x}" y="${y}" fill="${fill}" font-family="Arial,Helvetica,sans-serif" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${xml(value)}</text>`
    );
  }

  done() {
    return this.parts.join('\n') + '\n</svg>\n';
  }
}

function metric(
  c: Canvas,
  x: number,
  y: number,
  w: number,
  label: string,
  value: string,
  accent: string,
  sub: string
) {
  c.rect(x, y, w, 98, c.theme.panel, 12, c.theme.line);
  c.rect(x + 14, y + 14, 4, 18, accent, 2);
  c.text(x + 25, y + 28, label, 15, c.theme.muted, 700);
  c.text(x + 16, y + 65, value, 31, c.theme.ink, 700);
  c.text(x + 17, y + 84, sub, 12, c.theme.muted);
}

export function renderOverview(mode: keyof typeof THEMES, s: Snapshot) {
  const t = THEMES[mode];
  const top = s.languages.slice(0, 4);

  const other = s.languages
    .slice(4)
    .reduce((sum, [, v]) => sum + v, 0);

  if (other) top.push(['Other', other]);

  const height = 390 + Math.max(1, top.length) * 32;

  const c = new Canvas(
    t,
    height,
    'GitHub public repository overview',
    `${s.publicRepos} public repositories, ${s.originalProjects} original projects, ${s.recentProjects} active in the last 90 days, ${s.stars} stars, ${s.forks} forks, ${s.followers ?? 'unknown'} followers. Primary languages by repository count.`
  );

  c.text(24, 30, '01 / GITHUB INSIGHTS', 13, t.teal, 700);
  c.text(24, 64, 'GitHub at a glance', 29, t.ink, 700);
  c.rect(716, 24, 180, 30, t.tint, 15);
  c.text(806, 44, 'AUTO-UPDATED', 13, t.teal, 700, 'middle');
  c.text(24, 85, 'Public inventory · original projects · community', 15, t.muted);

  const metrics: [string, number | null, string, string][] = [
    ['Public repositories', s.publicRepos, t.teal, 'All public owned repositories'],
    ['Original projects', s.originalProjects, t.blue, 'Excludes forks and archived'],
    ['Recently active', s.recentProjects, t.warm, 'Project pushes · last 90 days'],
    ['Stars received', s.stars, t.warm, 'Across public repositories'],
    ['Forks received', s.forks, t.blue, 'Across public repositories'],
    ['Followers', s.followers, t.teal, 'Public follower count'],
  ];

  metrics.forEach(([label, value, accent, sub], i) =>
    metric(
      c,
      24 + (i % 3) * 294,
      101 + Math.floor(i / 3) * 110,
      284,
      label,
      n(value),
      accent,
      sub
    )
  );

  c.text(24, 350, 'Primary project languages', 22, t.ink, 700);

  c.text(
    24,
    373,
    'Primary language by project count · ' +
      s.languageTotal + ' classified · ' +
      (s.originalProjects - s.languageTotal) + ' unclassified',
    14,
    t.muted
  );

  if (!top.length) {
    c.text(24, 400, 'No primary language data available.', 16, t.muted);
  }

  top.forEach(([language, value], i) => {
    const y = 392 + i * 32;

    c.text(24, y + 14, cut(language, 25), 15, t.ink, 700);
    c.rect(220, y + 2, 497, 17, t.track, 8);

    c.rect(
      220,
      y + 2,
      Math.max(2, Math.round(497 * value / Math.max(1, s.languageTotal))),
      17,
      [t.teal, t.blue, t.warm, t.teal, t.blue][i],
      8
    );

    c.text(
      896,
      y + 15,
      `${value} · ${(100 * value / s.languageTotal).toFixed(1)}%`,
      15,
      t.muted,
      700,
      'end'
    );
  });

  return c.done();
}

export function renderAbout(mode: keyof typeof THEMES) {
  const t = THEMES[mode];

  const c = new Canvas(
    t,
    322,
    'About Rishabh Shah',
    'Frontend-focused software developer in Ontario, Canada. 3+ years of professional experience. React, Next.js and TypeScript. Fintech modernization at HCLTech; full-stack development with Java, Spring Boot, Node.js and Express.js.'
  );

  c.text(24, 31, 'ABOUT / ENGINEERING PROFILE', 13, t.teal, 700);
  c.text(24, 65, 'Design-minded. Performance-driven.', 28, t.ink, 700);
  c.text(24, 90, 'Building accessible, maintainable web applications.', 16, t.muted);

  const sections = [
    [
      '01',
      'Frontend architecture',
      'React · Next.js · TypeScript',
      'Reusable components and scalable state'
    ],
    [
      '02',
      'Performance engineering',
      'Lazy loading · Bundle optimization',
      'Fast, responsive user experiences'
    ],
    [
      '03',
      'Full-stack development',
      'Java · Spring Boot · Node.js · Express.js',
      'Backend services and API integration'
    ],
    [
      '04',
      'Quality & delivery',
      'Accessibility · Testing · CI/CD',
      'Thoughtful, reliable engineering'
    ],
  ];

  sections.forEach(([no, title, tech, desc], i) => {
    const x = 24 + (i % 2) * 442;
    const y = 110 + Math.floor(i / 2) * 94;
    const accent = [t.teal, t.blue, t.warm, t.teal][i];

    c.rect(x, y, 430, 84, t.panel, 12, t.line);
    c.rect(x + 12, y + 13, 39, 39, t.tint, 9);

    c.text(x + 31.5, y + 39, no, 15, accent, 700, 'middle');
    c.text(x + 63, y + 24, title, 18, t.ink, 700);
    c.text(x + 63, y + 45, tech, 14, accent, 700);
    c.text(x + 63, y + 65, desc, 14, t.muted);
  });

  c.text(24, 310, '3+ years of professional experience', 13, t.teal, 700);
  c.text(896, 310, 'Ontario, Canada · Open to opportunities', 13, t.muted, 700, 'end');

  return c.done();
}

export function renderImpact(mode: keyof typeof THEMES) {
  const t = THEMES[mode];

  const c = new Canvas(
    t,
    148,
    'Engineering impact',
    'HCLTech: over 50% reduction in page load time, 30% application performance improvement, and 20% reduction in deployment time.'
  );

  const cards = [
    ['50%+', 'Page load reduction', 'Code splitting and lazy loading', t.teal],
    ['30%', 'Performance improvement', 'Data fetching and rendering', t.blue],
    ['20%', 'Deployment time reduction', 'Jenkins CI/CD optimization', t.warm],
  ];

  cards.forEach(([value, label, detail, accent], i) => {
    const x = 24 + i * 294;

    c.rect(x, 16, 284, 116, t.panel, 12, t.line);
    c.rect(x + 14, 29, 4, 28, accent, 2);
    c.text(x + 27, 54, value, 30, t.ink, 700);
    c.text(x + 16, 83, label, 17, t.ink, 700);
    c.text(x + 16, 107, detail, 14, t.muted);
  });

  return c.done();
}

export function renderToolkit(mode: keyof typeof THEMES) {
  const t = THEMES[mode];

  const c = new Canvas(
    t,
    462,
    'Technical toolkit',
    'React, Next.js, TypeScript, JavaScript, Angular, RxJS, Java, Spring Boot, Node.js, Express.js, C# and .NET, state management, testing, databases, AWS and CI/CD.'
  );

  const groups = [
    [
      'Frontend',
      'React · Next.js (SSR) · TypeScript · JavaScript',
      'HTML5 · CSS3 · React Hooks',
      'Angular (familiarity)'
    ],
    [
      'UI & design',
      'Tailwind CSS · SCSS · Material UI (MUI)',
      'Ant Design · Figma · Framer Motion',
      'Responsive UI · WCAG'
    ],
    [
      'State & APIs',
      'Redux Toolkit · Context API · RxJS',
      'RESTful APIs · GraphQL · Apollo Client',
      'React Router · Chart.js'
    ],
    [
      'Backend & data',
      'Java · Spring Boot · Node.js · Express.js',
      'C# / .NET · SQL · MySQL',
      'PostgreSQL · SQL Server'
    ],
    [
      'Testing & quality',
      'Jest · React Testing Library · Cypress',
      'Vitest · Selenium · ESLint',
      'Unit testing · Code reviews'
    ],
    [
      'Build, cloud & CI/CD',
      'Webpack · Vite · Docker · Git / GitHub',
      'GitHub Actions · Jenkins · AWS',
      'EC2 · S3 · Lambda · Postman · Jira'
    ],
  ];

  groups.forEach(([title, ...lines], i) => {
    const x = 24 + (i % 2) * 442;
    const y = 16 + Math.floor(i / 2) * 144;
    const accent = [t.blue, t.warm, t.teal, t.blue, t.teal, t.warm][i];

    c.rect(x, y, 430, 130, t.panel, 12, t.line);
    c.rect(x + 14, y + 13, 4, 23, accent, 2);
    c.text(x + 27, y + 31, title, 20, t.ink, 700);

    lines.forEach((line, j) =>
      c.text(x + 18, y + 59 + j * 22, line, 15, t.muted, 600)
    );
  });

  return c.done();
}

const FEATURED = [
  {
    slug: 'little-lemon',
    name: 'Little Lemon',
    category: '01 / WEB APPLICATION',
    repo: 'LittleLemon',
    stack: 'React · JavaScript',
    lines: ['Restaurant reservation experience', 'Accessible forms and booking state'],
    icon: 'calendar'
  },
  {
    slug: 'name-sorter',
    name: 'Name Sorter CLI',
    category: '02 / NODE.JS CLI',
    repo: 'NameSorterApplication',
    stack: 'Node.js · JavaScript',
    lines: ['Input validation and file output', 'Deterministic sorting and tests'],
    icon: 'terminal'
  },
  {
    slug: 'react-patterns',
    name: 'React Patterns',
    category: '03 / FRONTEND ARCHITECTURE',
    repo: 'ReactPatterns',
    stack: 'React · JavaScript',
    lines: ['Reusable component patterns', 'Composition and maintainable UI'],
    icon: 'layers'
  },
  {
    slug: 'react-testing',
    name: 'React Testing',
    category: '04 / ENGINEERING QUALITY',
    repo: 'ReactJestTestingApp',
    stack: 'Jest · Testing Library',
    lines: ['Component testing examples', 'Practical test-driven techniques'],
    icon: 'check'
  },
] as const;

function renderProject(
  mode: keyof typeof THEMES,
  p: typeof FEATURED[number]
) {
  const t = THEMES[mode];

  const icons = {
    calendar: '<rect x="9" y="12" width="26" height="24" rx="4"/><path d="M15 8v8m14-8v8M9 21h26m-18 7h4m5 0h4"/>',
    terminal: '<rect x="8" y="10" width="28" height="24" rx="4"/><path d="m13 17 6 5-6 5m9 0h8"/>',
    layers: '<path d="m22 7 15 8-15 8-15-8Zm-15 15 15 8 15-8M7 29l15 8 15-8"/>',
    check: '<rect x="9" y="8" width="26" height="28" rx="4"/><path d="m15 22 5 5 10-11"/>'
  };

  return `<svg xmlns="http://www.w3.org/2000/svg" width="446" height="180" viewBox="0 0 446 180" role="img" aria-label="${xml(p.name + ' — ' + p.stack + '. ' + p.lines.join('. '))}">
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${t.panel}"/><stop offset="1" stop-color="${t.bg}"/></linearGradient></defs>
<rect x="1" y="1" width="444" height="178" rx="16" fill="url(#bg)" stroke="${t.line}"/>
<rect x="17" y="17" width="51" height="51" rx="12" fill="${t.tint}"/>
<g transform="translate(21 21)" stroke="${t.teal}" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round">${icons[p.icon]}</g>
<g font-family="Arial,Helvetica,sans-serif">
<text x="82" y="29" fill="${t.teal}" font-size="11" font-weight="700">${xml(p.category)}</text>
<text x="82" y="56" fill="${t.ink}" font-size="22" font-weight="700">${xml(p.name)}</text>
<text x="18" y="90" fill="${t.muted}" font-size="15">${xml(p.lines[0])}</text>
<text x="18" y="112" fill="${t.muted}" font-size="15">${xml(p.lines[1])}</text>
<rect x="17" y="133" width="245" height="30" rx="8" fill="${t.track}"/>
<text x="29" y="152" fill="${t.blue}" font-size="13" font-weight="700">${xml(p.stack)}</text>
<text x="424" y="152" fill="${t.teal}" text-anchor="end" font-size="13" font-weight="700">VIEW CODE ↗</text>
</g></svg>\n`;
}

export function renderRecent(
  mode: keyof typeof THEMES,
  s: Snapshot
) {
  const t = THEMES[mode];

  const c = new Canvas(
    t,
    92 + Math.max(1, s.recent.length) * 65 + 17,
    'Recently updated public repositories',
    s.recent.map(
      r => r.name + ', ' +
        (r.language ?? 'Unclassified') + ', ' +
        (r.pushed_at?.slice(0, 10) ?? 'date unavailable')
    ).join('; ')
  );

  c.text(24, 30, '02 / LATEST PROJECTS', 13, t.teal, 700);
  c.text(24, 64, 'Recently updated projects', 27, t.ink, 700);
  c.text(896, 62, 'Latest public pushes', 14, t.muted, 700, 'end');

  if (!s.recent.length) {
    c.text(24, 130, 'No original public projects yet.', 15, t.muted);
  }

  s.recent.forEach((r, i) => {
    const y = 83 + i * 65;

    c.rect(24, y, 872, 58, t.panel, 11, t.line);
    c.rect(36, y + 11, 36, 36, t.tint, 9);

    c.text(54, y + 34, String(i + 1).padStart(2, '0'), 13, t.teal, 700, 'middle');
    c.text(87, y + 23, cut(r.name, 47), 18, t.ink, 700);
    c.text(87, y + 43, cut(r.language ?? 'Unclassified', 38), 14, t.muted);
    c.text(879, y + 33, r.pushed_at?.slice(0, 10) ?? '—', 15, t.blue, 700, 'end');
  });

  return c.done();
}

export function replaceSection(
  readme: string,
  marker: string,
  body: string
) {
  const start = '<!-- ' + marker + ':START -->';
  const end = '<!-- ' + marker + ':END -->';

  const a = readme.indexOf(start);
  const b = readme.indexOf(end);

  if (
    a < 0 ||
    b < a ||
    readme.indexOf(start, a + start.length) >= 0 ||
    readme.indexOf(end, b + end.length) >= 0
  ) {
    throw new Error('Missing or duplicate README markers: ' + marker);
  }

  return readme.slice(0, a + start.length) +
    '\n\n' + body.trim() + '\n\n' + readme.slice(b);
}

export function renderReadme(
  readme: string,
  owner: string,
  s: Snapshot
) {
  const summary = `<sub>Repository snapshot: ${prettyDate(s.date)} UTC · ${s.source ?? 'Automatically refreshed from the GitHub API.'}</sub>`;

  const cleaned = readme.replace(
    /<!-- PROFILE_RECENT:START -->[\s\S]*?<!-- PROFILE_RECENT:END -->\s*/g,
    ''
  );

  const eligible = new Map(
    s.eligibleProjects.map(name => [name.toLowerCase(), name])
  );

  const cards = FEATURED
    .filter(p => eligible.has(p.repo.toLowerCase()))
    .map((p, i) => {
      const path = './assets/generated/project-' + p.slug;

      const href = 'https://github.com/' +
        encodeURIComponent(owner) + '/' +
        encodeURIComponent(eligible.get(p.repo.toLowerCase())!);

      return (i > 0 && i % 2 === 0 ? '<br>\n  ' : '') +
        `<a href="${href}"><picture><source media="(prefers-color-scheme: dark)" srcset="${path}-dark.svg"><source media="(prefers-color-scheme: light)" srcset="${path}-light.svg"><img src="${path}-light.svg" width="48%" alt="${xml(p.name + ' — ' + p.stack)}"></picture></a>`;
    });

  const featured = cards.length
    ? '<p align="center">\n  ' + cards.join('\n  ') + '\n</p>'
    : '_Explore my available public repositories._';

  return replaceSection(
    replaceSection(cleaned, 'PROFILE_SUMMARY', summary),
    'PROFILE_FEATURED',
    featured
  );
}

const CONTACTS = [
  [
    'linkedin',
    'LinkedIn',
    'LET’S CONNECT',
    '#14587B',
    '#E0F5FF',
    '<rect x="10" y="10" width="20" height="20" rx="3"/><path d="M15 17v9m0-13v1m5 12v-9m0 4c0-5 6-5 6 0v5"/>'
  ],
  [
    'email',
    'Email',
    'GET IN TOUCH',
    '#265B59',
    '#D5F6EC',
    '<rect x="10" y="12" width="20" height="16" rx="2"/><path d="m11 14 9 7 9-7"/>'
  ],
] as const;

function renderBadge(
  title: string,
  sub: string,
  bg: string,
  accent: string,
  shape: string
) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="182" height="54" viewBox="0 0 182 54" role="img" aria-label="${title}: ${sub}">
<rect x="1" y="1" width="180" height="52" rx="12" fill="${bg}" stroke="${accent}" stroke-opacity=".45"/>
<rect x="9" y="9" width="36" height="36" rx="8" fill="#FFFFFF" fill-opacity=".1"/>
<g transform="translate(7 7)" stroke="${accent}" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round">${shape}</g>
<text x="54" y="23" font-family="Arial,sans-serif" font-size="15" font-weight="700" fill="#FFFFFF">${title}</text>
<text x="54" y="37" font-family="Arial,sans-serif" font-size="9" font-weight="700" letter-spacing=".55" fill="${accent}">${sub}</text>
<path d="m166 19 5 5-5 5" stroke="${accent}" stroke-width="1.6" stroke-linecap="round" fill="none"/>
</svg>
`;
}

async function writeChanged(path: string, content: string) {
  if (await readFile(path, 'utf8').catch(() => null) !== content) {
    await writeFile(path, content, 'utf8');
  }
}

export async function publish(
  root: string,
  owner: string,
  snapshot: Snapshot
) {
  const readmePath = resolve(root, 'README.md');

  const readme = renderReadme(
    await readFile(readmePath, 'utf8'),
    owner,
    snapshot
  );

  const generated = resolve(root, 'assets', 'generated');

  await mkdir(generated, { recursive: true });

  const outputs = [
    ...(['light', 'dark'] as const).flatMap(mode => [
      [
        resolve(generated, 'github-stats-' + mode + '.svg'),
        renderOverview(mode, snapshot)
      ],
      [
        resolve(generated, 'about-' + mode + '.svg'),
        renderAbout(mode)
      ],
      [
        resolve(generated, 'engineering-highlights-' + mode + '.svg'),
        renderImpact(mode)
      ],
      [
        resolve(generated, 'tech-stack-' + mode + '.svg'),
        renderToolkit(mode)
      ],
      [
        resolve(generated, 'recent-' + mode + '.svg'),
        renderRecent(mode, snapshot)
      ],
    ]),

    ...(['light', 'dark'] as const).flatMap(mode =>
      FEATURED.filter(p =>
        snapshot.eligibleProjects.some(
          name => name.toLowerCase() === p.repo.toLowerCase()
        )
      ).map(p => [
        resolve(generated, 'project-' + p.slug + '-' + mode + '.svg'),
        renderProject(mode, p)
      ])
    ),

    ...CONTACTS.map(([file, ...args]) => [
      resolve(generated, file + '.svg'),
      renderBadge(...args)
    ]),

    [readmePath, readme],
  ];

  for (const [path, content] of outputs) {
    await writeChanged(path, content);
  }

  // Only remove obsolete files in the generator-owned directory.
  const keep = new Set(outputs.map(([path]) => path));

  for (const entry of await readdir(generated, { withFileTypes: true })) {
    const path = resolve(generated, entry.name);

    if (entry.isFile() && !keep.has(path)) {
      await unlink(path);
    }
  }
}

function selfTest() {
  const marker = '<!-- TEST:START -->\nold\n<!-- TEST:END -->';

  assert.equal(
    replaceSection(marker, 'TEST', 'new'),
    '<!-- TEST:START -->\n\nnew\n\n<!-- TEST:END -->'
  );

  const owner = 'example-user';
  const date = '2026-11-28';

  const repo: Repo = {
    name: 'project',
    private: false,
    fork: false,
    archived: false,
    language: 'TypeScript',
    pushed_at: date,
    created_at: date,
    stargazers_count: 2,
    forks_count: 1,
    description: null,
    html_url: '',
    owner: { login: owner }
  };

  const s = summarize(
    owner,
    { public_repos: 1, followers: 2 },
    [repo, { ...repo, name: 'private', private: true }],
    date
  );

  assert.equal(s.originalProjects, 1);
  assert.equal(s.stars, 2);
  assert.equal(s.recent.length, 1);
  assert.ok(renderOverview('dark', s).includes('TypeScript'));

  console.log('Profile generator self-test passed.');
}

async function main() {
  if (process.argv.includes('--self-test')) {
    selfTest();
    return;
  }

  const owner = process.env.PROFILE_OWNER ?? 'RishabhShah9771';

  validLogin(owner);

  const root = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..'
  );

  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const date = today();

  const { account, repos } = await collectPublic(
    owner,
    publicRequester(token)
  );

  await publish(
    root,
    owner,
    summarize(owner, account, repos, date)
  );

  console.log('Profile statistics refreshed for ' + owner + '.');
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch(error => {
    console.error(
      error instanceof Error ? error.message : 'Profile generation failed'
    );
    process.exitCode = 1;
  });
}
