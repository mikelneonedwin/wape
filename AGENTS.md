# Wape agent notes

## Communities

When I refer to a community, I mean the WhatsApp group that holds the community's full membership, the announcement group (`chat.group_type = 3`). The community's actual name is the subject of its root chat (`chat.group_type = 1`), and that name is what should be displayed, but every count, lookup, ranking, closed or left check, and other dealing with the community must use the announcement group.

How to tell the two records apart in a backup:

- Community root: `chat.group_type = 1`. Its `group_participant_user` rows are only the members WhatsApp lets you see, the community admins plus members of the groups you share. Treat that number as partial and never as the community's size.
- Announcement group: `chat.group_type = 3` for the same community. Its `group_participant_user` rows are the full community membership. `chat.group_member_count` is often `-1`, so the announcement group's participant rows are the reliable source.

In code, `GroupSummary.isCommunityRoot` marks the root and `GroupSummary.isAnnouncement` marks the full-membership group. `communityName` is the name shared by both records. When both records are present, keep one row per community, display the root's name, and read the numbers from the announcement group, as `resolveCommunityRankGroups` and `collapseCommunityGroups` do.
