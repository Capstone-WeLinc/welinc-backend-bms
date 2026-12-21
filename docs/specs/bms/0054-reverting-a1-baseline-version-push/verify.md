# Verify: revert BMS A1 baseline-version push

## Revert

- [x] Prepare the revert of commits `aad19df` and `bb2b945` on a separate branch using a regular revert commit.
- [x] Leave the running BMS dispatcher, persistent impacts, and delivered notifications unchanged.
- [x] Leave VMMMS and VRMS repositories, databases, and containers unchanged.
- [x] Avoid force-pushing or rewriting branch history.
- [x] Open revert pull request [#115](https://github.com/Capstone-WeLinc/welinc-backend-bms/pull/115) against `development`.
- [ ] Confirm required CI checks pass before merge.
