- [Pully](#pully)
  - [Getting started](#getting-started)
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

TODO: Describe the options? Show sample messages?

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
