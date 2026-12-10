- [Pully](#pully)
  - [Getting started](#getting-started)
  - [Action inputs](#action-inputs)
  - [Renovate PR grouping](#renovate-pr-grouping)

# Pully

Get an overview of PR statuses in slack in a high-paced environment.

This is a CI job that constantly updates one minimal slack message in a single
channel per PR.

This is self-contained in the repo, and required no extra running services if
you are using Github (and could be easily extended to Gitlab/other Git vendors
with a CI platform).

NOTE READ THIS: that pully will store some information in a dedicated orphan
branch, called `.pullystate`. This could potentially become flattened and
forcepushed in the future, and is not meant as a complete record. This is to
avoid needing to have readpermissions for slack channels (TODO: verify that
write/update permission does not imply read rights).

## Action inputs

| Input                                          | Required | Default  | Description                                                                                                                                                                                        |
| ---------------------------------------------- | -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_TOKEN`                                 | Yes      | —        | GitHub token with repository read/write permissions for Pully state.                                                                                                                               |
| `PULLY_SLACK_CHANNEL`                          | Yes      | —        | ID of the Slack channel where Pully posts.                                                                                                                                                         |
| `PULLY_SLACK_TOKEN`                            | Yes      | —        | Slack token with `chat:write` access to the channel.                                                                                                                                               |
| `POST_INITIAL_DRAFT`                           | No       | Disabled | Set to a non-empty value to post when a PR is first opened as a draft.                                                                                                                             |
| `PULLY_HIDE_REPOSITORY_OWNER_IN_SLACK_MESSAGE` | No       | Disabled | Set to a non-empty value to omit the repository owner from Slack messages.                                                                                                                         |
| `PULLY_REVIEW_STATUS_ON_NEW_LINE`              | No       | Disabled | Set to a non-empty value to put review status on a second line.                                                                                                                                    |
| `PR_DESCRIPTION_CONTENT_LENGTH`                | No       | `100`    | Maximum length of the message content before the review status.                                                                                                                                    |
| `PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED`            | No       | Disabled | Set to a non-empty value to hide review statuses on closed or merged PRs.                                                                                                                          |
| `PULLY_ENABLE_RENOVATE_GROUPING`               | No       | `false`  | Set to `"true"` to group Renovate PRs and send grouped reminders. Renovate must apply the `renovate` label for the GitHub search links to work; see [Renovate PR grouping](#renovate-pr-grouping). |

## Getting started

1. Create a dedicated slack channel for pully to post to, note down its channel
   ID. You can find this by opening the slack channel in your browser. The URL
   should have format `something.slack.com/client/<clientid>/<channelid>`
2. Generate a slack token with permission to write to this channel, and nothing
   else preferrably (not read either).
3. Configure your repo's secrets:
   - `PULLY_SLACK_CHANNEL`: The channel id of the channel you made in step 1.
   - `PULLY_SLACK_TOKEN`: The slack token with permission to post to only
     `PULLY_SLACK_CHANNEL`, that you made in step 2.
4. (Optional, omitting this will lead to github usernames being posted) Commit
   the initial `.pully/userconfig.json` to your project's default branch
   (typically main), where you specify optional information about the authors.
   If you do not wish to share this information, the only effect is that the
   slack message wont @-mention requested reviewers, and we will use github
   usernames instead of first names when reporting approvals and change
   requests.

```
{
  "known_authors": [
    {
      "githubUsername": "kristoffer-monsen-bulder",
      "slackMemberId": "U08FWFQPT60",
      "firstName": "Kris",
      "slackmoji": ":+1:"
    },
    {
      "githubUsername": "N35N0M",
      "slackMemberId": "U08FWFQPT60",
      "firstName": "Kris",
      "slackmoji": ":+1:"
    }
  ]
}
```

6. Add the pully github action to the `.github/workflows` folder of your repo's
   main branch. An example is found in this repos self-test,
   `pully/.github/workflows/pully.yml`. Replace the self-test commit SHA with a
   github release tag (or its SHA, to guarantee that the content doesnt change):
   https://github.com/N35N0M/pully/tags
7. Create a new PR, the pully github action should run when you create the PR
   and post to your slack channel.
