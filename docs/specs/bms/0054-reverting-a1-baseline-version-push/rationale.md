# 0054. Revert the BMS A1 baseline-version push: rationale

The baseline-version fix and its verification note were pushed directly to BMS `development`, although GitHub reported that changes should use a pull request and the required CI check was expected. The user requested that those changes be reverted from `development`. A regular revert commit on a separate branch and a pull request preserves history and lets required review and CI run.

The user chose a GitHub-only revert. The running dispatcher, three persisted work impacts, and six notifications already delivered to Booking are intentionally left untouched. Those records reflect the newer BMS UNDER_REPAIR event and should not be deleted as part of a source-history correction.
