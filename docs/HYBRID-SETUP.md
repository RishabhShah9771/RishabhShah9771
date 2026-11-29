# Hybrid refresh setup

Your profile remains a single-page, theme-aware GitHub README. You do not need to change its content whenever your projects change.

## How the two refresh paths work

- **Scheduled fallback**: the profile workflow checks GitHub's public REST API every five minutes (subject to GitHub Actions scheduling delays).
- **Event-driven refresh**: a private GitHub App listens for repository events. A small Cloudflare Worker verifies each webhook's HMAC-SHA256 signature and requests the profile workflow through GitHub's `workflow_dispatch` REST endpoint. This requires only Actions write permission on the profile repository, not write access to all your repos.
- **Native profile triggers**: profile source/README changes, fork and watch events are supported directly by GitHub Actions. Other integrations can also use the existing `repository_dispatch` event with type `profile-refresh` if authorized.
- **No feedback loop**: pushes to the profile repository are ignored by the relay; the profile workflow does not stage the webhook source files and commits only changed generated files. Workflow concurrency serializes refreshes and supersedes extra pending runs.

With the webhook enabled and GitHub delivering an event, repository creation/deletion, renames, visibility changes, archive changes, pushes, stars/un-stars, and new forks request an earlier refresh. GitHub does not expose personal-account follower changes as webhooks; followers, fork removals, any missed webhook delivery, API propagation delays, uninstalled repositories and other unsupported events are handled by the scheduled fallback. Instant display is not guaranteed: the webhook dispatch starts a workflow request, the runner must become available, the API must reflect the change, and GitHub may cache profile images.

## 1. Create the profile repository from scratch

Since the original repository has been deleted, create a new one first.

1. Open [New repository](https://github.com/new).
2. Set the owner to **RishabhShah9771** and the repository name to exactly **RishabhShah9771**.
3. Choose **Public**. This is necessary for the special profile README repository.
4. Enable **Add a README file** so a default branch is created. Leave the license and .gitignore templates unselected (the ZIP already includes .gitignore).
5. Click **Create repository**. You should see the special profile repository message.
6. Download/extract the new ZIP.

### Recommended upload method on Mac: GitHub Desktop

1. In [GitHub Desktop](https://desktop.github.com/), sign in to GitHub.
2. Choose File → Clone Repository, select **RishabhShah9771/RishabhShah9771**, and clone it to a local folder.
3. In GitHub Desktop choose Repository → Show in Finder. Do not delete the clone's hidden `.git` folder.
4. In the extracted ZIP folder press Cmd+Shift+. to reveal hidden files. Select all the extracted contents (not the enclosing directory), including `.github` and `.gitignore`, and copy them into the cloned folder. Replace the placeholder README when asked.
5. Back in GitHub Desktop verify all changed files are shown, especially `.github/workflows/update-profile-stats.yml`. Use commit summary `Install event-driven GitHub profile`, commit to main, then **Push origin**.

### Browser-only upload alternative

Upload the extracted README and all folders (assets, scripts, webhook, docs) to the root with Add file → Upload files. Verify paths are intact rather than flattened. If your browser omits hidden files, use Add file → Create new file and enter the exact path `.github/workflows/update-profile-stats.yml`; paste its included content and commit. Repeat for `.gitignore`. Do not upload a ZIP or the enclosing extraction folder itself.

### Verify the first refresh

1. Open [the profile repository's Actions](https://github.com/RishabhShah9771/RishabhShah9771/actions), select **Refresh GitHub profile statistics** and click **Run workflow** if the initial push did not already run it.
2. Confirm the workflow succeeds. The data bundled with the ZIP is an initial snapshot; the workflow replaces it with freshly queried public GitHub data. The five-minute fallback works even before completing the next steps.
3. Open [your public GitHub profile](https://github.com/RishabhShah9771) and verify the README is displayed. If the workflow cannot commit, check Settings → Actions → General and repository/branch protection settings.
4. Continue to Steps 2–6 for true event-driven updates. Create the new GitHub dispatch token after creating the new repository, since the previously deleted repo and newly created repo have different IDs.

## 2. Deploy the lightweight webhook receiver

You need a Cloudflare account, Node.js (24 recommended), and npm. The receiver uses the Worker runtime's built-in web APIs and no application dependencies. Cloudflare's Free plan may be sufficient for typical personal-profile traffic; check [current limits](https://developers.cloudflare.com/workers/platform/limits/) and your account settings before enabling it.

Open Terminal on your Mac. Navigate to the **webhook** directory from the extracted ZIP (you can type `cd ` and drag the folder into Terminal, then press Enter). Run:

```bash
npx wrangler@4 login
npx wrangler@4 deploy
```

Complete Cloudflare's sign-in prompt if one appears. The Worker name is `rishabh-profile-refresh`. Copy the HTTPS URL printed by the successful deploy. Your webhook URL will be that URL followed by `/github-webhook`.

If your profile repository uses a different default branch than `main`, change only `PROFILE_BRANCH` in `webhook/wrangler.toml` before deploying (the supplied values are for RishabhShah9771's main branch).

## 3. Make a narrowly scoped GitHub token

1. Open [GitHub's fine-grained personal access token settings](https://github.com/settings/personal-access-tokens/new).
2. Give the token a name, e.g. `Profile refresh relay`. Set the resource owner to **RishabhShah9771**.
3. Select **Only select repositories** and choose **RishabhShah9771/RishabhShah9771** ONLY.
4. Under repository permissions, grant **Actions: Read and write**. Metadata is read-only by default; leave every unrelated permission at No access. Contents write access is NOT needed for this relay.
5. Set a suitable expiration and generate the token. Token expiry is a credential lifecycle issue, not an ongoing manual profile update: renew it and replace the Worker secret when necessary. Avoid sharing it.
6. In Terminal (still in the webhook directory), run:

```bash
npx wrangler@4 secret put GITHUB_DISPATCH_TOKEN
```

Paste the token when Wrangler prompts. **Never put it in README.md, source code, wrangler.toml or GitHub commits.**

## 4. Configure a webhook signing secret

Generate a random secret locally:

```bash
openssl rand -hex 32
```

Keep the result private. Add that exact same value to the Worker:

```bash
npx wrangler@4 secret put GITHUB_WEBHOOK_SECRET
```

Paste the generated value at the prompt. You will also enter it in the GitHub App's Webhook secret field. Do not commit it.

## 5. Create a GitHub App to listen to your repositories

1. Open [GitHub Apps settings](https://github.com/settings/apps/new).
2. Set a unique app name (for example, `Rishabh Profile Refresh`, with a suffix if the name is taken). Use `https://github.com/RishabhShah9771` as the homepage URL.
3. Leave callback URLs empty; do not request user authorization on installation. Enable the webhook and enter the HTTPS URL from Step 2 ending in `/github-webhook`.
4. Enter the **same generated webhook secret** from Step 4.
5. Under Repository permissions, set:
   - **Metadata: Read-only** (required/default).
   - **Contents: Read-only** (needed for push and fork notifications).
   - All other permissions: **No access**. No account or organization permissions are needed.
6. Subscribe to these events: **Repository**, **Push**, **Star**, **Fork**. Also select **Public** if shown (the repository event already handles visibility changes). Installation events are sent automatically to the App.
7. For where the App may be installed, select **Only on this account**. Create the App.
8. Open the App's **Install App** page and install it on your own account. Choose **All repositories** for future repositories to be included automatically. No App private key is required, because this App receives webhooks only.

**Privacy choice:** All repositories grants the read-only App access to both public and private repositories, and webhook deliveries can contain private repository/commit metadata. The Worker rejects ordinary private activity, does not log/persist/forward payloads, and sends no source repository data to the profile workflow. The generator still publishes only public GitHub data. If you do not want private repository webhook metadata processed by Cloudflare, choose **Only select repositories** and include your public repositories only; newly created repos will still be detected by the scheduled refresh, but won't have immediate webhook coverage until added to the App. Previously published public metadata may remain in Git history after a repository becomes private.

## 6. Test the hybrid workflow

1. Open the GitHub App settings, then **Advanced** / recent webhook deliveries. Its signed `ping` should have HTTP 200 and response `Webhook verified`; you can redeliver an initial ping if needed.
2. Make a normal push to an existing public project (not the profile repository) or create a public repository you actually need. A relevant webhook should get HTTP 202 and response `Refresh requested`.
3. Open the profile repository's Actions page. An on-demand workflow run should appear with event `workflow_dispatch` and title `Profile refresh · GitHub webhook`. Check that it completes successfully.
4. Check the rendered profile. If the data is unchanged the workflow deliberately skips the commit. Otherwise the changed cards/README are committed automatically.

The five-minute schedule still operates. A failed webhook delivery (including expired token) does not disable scheduled refresh. The event-driven path is primary; a fully event-only system would miss personal-account follower changes, deleted forks in other accounts, the rolling 90-day activity boundary, delayed API results and missing deliveries. The fallback therefore intentionally stays enabled. Profile-view estimates are provided by the independent view counter, not by GitHub Actions.

## Troubleshooting

| Webhook response | Meaning |
| --- | --- |
| 200 Webhook verified | Signed ping accepted. |
| 200 Ignored | Event does not affect this public profile (e.g. private push or profile bot push). |
| 202 Refresh requested | GitHub accepted a workflow dispatch; check Actions for run outcome. It does not mean the cards are already updated. |
| 401 Unauthorized | Signing secrets mismatch or signature missing. |
| 413 Payload too large | Payload exceeds the receiver's 5 MiB protection limit; fallback refresh covers it. |
| 503 Relay is not configured | Worker credentials or variables are missing. |
| 502 GitHub dispatch rejected/unavailable | Check the token, permissions, default branch and workflow filename. Scheduled fallback remains available. |

To replace an expiring token, issue a new fine-grained token with the same narrow permissions, then rerun `npx wrangler@4 secret put GITHUB_DISPATCH_TOKEN` from the webhook folder. Revoke the old token.

To use scheduled-only mode again, deactivate the App's webhook or uninstall the App, revoke the dispatch token, and remove the Worker in Cloudflare if desired. You do not need to change the profile README.

## Developer checks

From the repository root:

```bash
node --test scripts/profile-stats.test.ts webhook/webhook.test.mjs
node scripts/generate_profile_stats.ts --self-test
```

All tests use local fixtures, mocked REST dispatch and mock signing credentials. They do not call GitHub or create real repositories. Live deployment/dispatch must be verified in your own accounts using Step 6.

### Official references

- [GitHub App webhooks](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/using-webhooks-with-github-apps)
- [GitHub webhook events and payloads](https://docs.github.com/en/webhooks/webhook-events-and-payloads)
- [GitHub REST: workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
- [GitHub workflow triggering events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
- [Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
