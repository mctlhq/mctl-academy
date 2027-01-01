# ChatGPT and Codex Plugin Directory

MCTL Academy's submission uses the personal connection at
`https://academy.mctl.ai/mcp/me`. It follows the
[Claude listing](https://claude.ai/directory/connectors/mctl-academy) and its
[submission packet](claude-connectors-directory.md). The ChatGPT custom
connection was validated before this submission. An imported draft still
needs its own domain verification, OAuth connection and tool scan.

## Package

The [manifest](chatgpt-plugin-directory/.codex-plugin/plugin.json) contains the
listing copy and the five positive and three negative review cases (the portal accepts exactly five and three). The
[study plan skill](chatgpt-plugin-directory/skills/study-plan/SKILL.md) orders
course domains the same way as the progress card. The
[MCP configuration](chatgpt-plugin-directory/.mcp.json) uses a predefined OAuth public client with PKCE for the OpenAI Platform
scanner. It uses the authorization and token endpoints advertised by Academy. The portal accepted
the Education & Research category and the verified MCTL business publisher. There is
no country allowlist in the draft.

Before connecting a new production deployment, register the dedicated client
with the Academy operator script from the production container:

```sh
bun scripts/oauth-client.mjs create --client-id openai-platform-review \
  --name 'OpenAI Platform Review' \
  --redirect-uri https://chatgpt.com/connector/oauth/t9G_22qaMzvR \
  --actor <operator-id>
```

The script binds the client to Academy's personal MCP resource. The approval
screen and PKCE are required. The client cannot use any other redirect URI.

The package reuses the Academy icon at `client/public/icons/icon-512.png`.
Build the ZIP from the repository root using these commands:

```sh
bundle_dir=$(mktemp -d)
mkdir "$bundle_dir/assets" "$bundle_dir/.codex-plugin"
cp docs/listings/chatgpt-plugin-directory/.codex-plugin/plugin.json "$bundle_dir/.codex-plugin/"
cp docs/listings/chatgpt-plugin-directory/.mcp.json "$bundle_dir/"
cp client/public/icons/icon-512.png "$bundle_dir/assets/academy.png"
cp -R docs/listings/chatgpt-plugin-directory/skills "$bundle_dir/"
(cd "$bundle_dir" && zip -X -q -r mctl-academy.zip .codex-plugin/plugin.json .mcp.json assets/academy.png skills)
printf '%s\n' "$bundle_dir/mctl-academy.zip"
```

The manifest imports the [review walkthrough](https://academy.mctl.ai/demo/chatgpt-review-walkthrough.mp4?v=0.1.182)
into Review details. It shows the eight ChatGPT cases in the manifest, including
a full practice session (start, answer, end), captured on Academy 0.1.180 with
practice open to every signed-in learner.

## Reviewer account

Provision a synthetic Academy learner using the release image and the
Academy database connection. Run `bun scripts/provision-reviewer.mjs`
with `DATABASE_URL` injected as it is for Academy and a generated
24–128 character `ACADEMY_REVIEWER_PASSWORD` from the secret store. The
script seeds solved questions and open mistakes in Agentic AI Builder and
AI CloudOps Engineer. Physical AI starts with no attempts. The same
password can be used to rerun provisioning without appending duplicate
sample attempts. Run this against the same content release that will be
reviewed.

Set `ACADEMY_REVIEWER_LOGIN=on` for Academy while the account is needed.
With personal MCP enabled, the OAuth login page offers **Directory reviewer
sign-in**. In Review details, give the reviewer the email
`openai-reviewer@academy.invalid`, the generated password, and these steps:

1. Connect MCTL Academy in ChatGPT. When redirected to Academy, use the
   **Directory reviewer sign-in** form at the top of the page: enter the
   credentials and select **Sign in**. Do not select **Continue with GitHub**;
   the demo account is not a GitHub account.
2. Review Academy's consent prompt and approve the requested access: reading
   progress and practice sessions, and recording practice answers.
3. Return to ChatGPT, select the plugin and follow the review cases.

Check the login in a clean browser off the company network. Keep the account
available throughout review. Keep the password in the secret store and
enter it only in OpenAI's private Review details. Turning the login flag off
prevents new password sign-ins. To end existing access, revoke OAuth
connections and delete the synthetic account through Academy's account menu
before turning the flag off.

## Video walkthrough

Record the imported draft in a fresh ChatGPT conversation with the seeded
account. Start at connection, show the Academy consent screen, then run the
cases in the manifest in order. For the study-plan case, open the interactive
card and show the recommended domain and the course switcher. Show case
results without revealing credentials, tokens or unrelated chats. Upload the
recording to a reviewer-accessible URL and verify playback while signed out.

## Submission

- After a rejection, address the feedback, raise `version` in the manifest and
  upload the new ZIP with **Create draft from ZIP**. The portal keeps the
  rejected version. Check the reviewer credentials in **Review information →
  Review details** for the new draft; they are never part of the ZIP. Version
  1.1.0 was rejected on 2027-01-01 (guideline 1.4, reviewer sign-in); 1.1.2
  follows the sign-in page fix in Academy 0.1.194 and shortens the description.
- Verify the business identity in [OpenAI organization settings](https://platform.openai.com/settings/organization/general).
  Select that identity and its owning project in [Plugins](https://platform.openai.com/plugins).
- Approve the public Terms text, deploy the Academy release and check the
  website, Terms, Privacy and Support URLs from a clean browser.
- Upload the ZIP, then open the MCP connection in the draft. Set
  `ACADEMY_OPENAI_APPS_CHALLENGE` on Academy to the portal-issued token
  for `academy.mctl.ai`. Verify that
  `https://academy.mctl.ai/.well-known/openai-apps-challenge` returns HTTP
  200 and the exact token as plain text. Complete Verify and Connect.
- Confirm the scan sees `academy_catalog`, `academy_course`,
  `academy_get_progress` and `academy_get_session` (read-only, visible to the
  model), and the app-only practice tools `academy_session_results`,
  `academy_start_session`, `academy_submit_answer` and
  `academy_finish_session`. Practice needs `ACADEMY_MCP_PRACTICE_OPEN=on` in
  production. Run all eight cases in ChatGPT with the reviewer account, including
  a full practice session (start, answer, end), and verify the cards and text
  results.
- Add reviewer access and the recording URL. Complete OpenAI's policy
  attestations and submit the draft for manual review. Publish the
  approved version when the owner authorizes publication.

The OpenAI submission and video fields are documented in the
[submission guide](https://developers.openai.com/plugins/deploy/submission).
Review expectations and the demo access requirements are in the
[MCP review guide](https://developers.openai.com/plugins/deploy/app-review).
