# Verify: revert BMS A1 baseline-version push

## Revert

- [x] Prepare the revert of commits `aad19df` and `bb2b945` on a separate branch using a regular revert commit.
- [x] Leave the running BMS dispatcher, persistent impacts, and delivered notifications unchanged.
- [x] Leave VMMS and VRMS repositories, databases, and containers unchanged.
- [x] Avoid force-pushing or rewriting branch history.
- [ ] Open the revert pull request against `development`.
- [ ] Confirm required CI checks pass before merge.
