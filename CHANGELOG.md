# Changelog

## [0.2.0](https://github.com/xtr-dev/payload-permissions/compare/v0.1.1...v0.2.0) - 2026-12-19

### Features
- give grants a title from holder and scope ([#35](https://github.com/xtr-dev/payload-permissions/issues/35)) ([a07e1df](https://github.com/xtr-dev/payload-permissions/commit/a07e1df894039046e2f1db24146a7e3cc6e1aa39))

### Other
- apply the documentation style ([#37](https://github.com/xtr-dev/payload-permissions/issues/37)) ([96027c7](https://github.com/xtr-dev/payload-permissions/commit/96027c74150f9bfeda93cb5fbbc2ce28543adcb4))
- link the shared documentation style rule ([#36](https://github.com/xtr-dev/payload-permissions/issues/36)) ([e8d05dc](https://github.com/xtr-dev/payload-permissions/commit/e8d05dcee3243be38b5651b6b0801bec9c02c6a5))
- pin the upgrade test to the v1 tag of the shared workflows ([#34](https://github.com/xtr-dev/payload-permissions/issues/34)) ([561c48e](https://github.com/xtr-dev/payload-permissions/commit/561c48ead4d78dd98ab586de1d449d3762ff0ff1))
- run the shared upgrade test ([#33](https://github.com/xtr-dev/payload-permissions/issues/33)) ([b656511](https://github.com/xtr-dev/payload-permissions/commit/b656511cf7037e399e17256eae3c617437083b80))

## [0.1.1](https://github.com/xtr-dev/payload-permissions/compare/v0.1.0...v0.1.1) - 2026-12-16

### Fixes
- read what a user holds once per request, also when Payload proxies the request ([#32](https://github.com/xtr-dev/payload-permissions/issues/32)) ([3362582](https://github.com/xtr-dev/payload-permissions/commit/336258297f49e786d920f53fa0c4d54a32e56dc2))

### Other
- **deps-dev:** force mongodb 7.10.0 and bson 7.3.4 in the dev tree ([#31](https://github.com/xtr-dev/payload-permissions/issues/31)) ([f4745c4](https://github.com/xtr-dev/payload-permissions/commit/f4745c4d6040f387f3d5370c0ceaa005dd36d546))
- **deps-dev:** Bump mongodb-memory-server from 10.1.4 to 12.0.0 ([#17](https://github.com/xtr-dev/payload-permissions/issues/17)) ([67a5da6](https://github.com/xtr-dev/payload-permissions/commit/67a5da6e84866ab5ce5c1dccaffa25094ff72fe1))
- **deps-dev:** Bump the development group across 1 directory with 6 updates ([#21](https://github.com/xtr-dev/payload-permissions/issues/21)) ([9d7c70c](https://github.com/xtr-dev/payload-permissions/commit/9d7c70c5f16787424bdb48929354814ed0753e24))
- point the README at the published package ([#19](https://github.com/xtr-dev/payload-permissions/issues/19)) ([3daf2f4](https://github.com/xtr-dev/payload-permissions/commit/3daf2f40a9d30711462883efc5bef1446bf840d0))

## [0.1.0] - 2026-12-15

### Features
- group holders, scoped guards and the test suites ([36087f7](https://github.com/xtr-dev/payload-permissions/commit/36087f7fc0842044693212537b32f36e2288baec))
- capabilities, roles and scoped grants for Payload ([669e5a7](https://github.com/xtr-dev/payload-permissions/commit/669e5a7377bb771808dd6ed7646b9cc4827a535c))

### Fixes
- only Payload's own hasAPIKey field counts as the user's own value ([#30](https://github.com/xtr-dev/payload-permissions/issues/30)) ([6e2b96f](https://github.com/xtr-dev/payload-permissions/commit/6e2b96f42702e8c73c3e410ca87d7b2cb7ab040d))
- no second read of the user for Payload's own hasAPIKey field ([#29](https://github.com/xtr-dev/payload-permissions/issues/29)) ([95cc7a9](https://github.com/xtr-dev/payload-permissions/commit/95cc7a920314500a376dfb2092d01c38e8af830c))
- computed fields of a user document come from the user's own reading ([#28](https://github.com/xtr-dev/payload-permissions/issues/28)) ([248418d](https://github.com/xtr-dev/payload-permissions/commit/248418d8a4af4d4774035594e67985dfe15024f9))
- user documents hold of other documents only what the user reads ([#27](https://github.com/xtr-dev/payload-permissions/issues/27)) ([2a20bf3](https://github.com/xtr-dev/payload-permissions/commit/2a20bf380ed07d75782ff5000bf97413e4932a63))
- check the join lists of the user document in login, refresh and the user of a request ([#26](https://github.com/xtr-dev/payload-permissions/issues/26)) ([dad34df](https://github.com/xtr-dev/payload-permissions/commit/dad34dff2a49f6e7d619870cdf642ba8a2ca7990))
- refuse a filter through a partly readable collection, and check join lists after the read ([#25](https://github.com/xtr-dev/payload-permissions/issues/25)) ([bafdf5e](https://github.com/xtr-dev/payload-permissions/commit/bafdf5e7016085868895a39003c5151f752d1491))
- answer only queries the plugin has judged, and require Payload 3.67 ([#24](https://github.com/xtr-dev/payload-permissions/issues/24)) ([65d4cda](https://github.com/xtr-dev/payload-permissions/commit/65d4cda71faa1f168d39e59d846df21591cd4e4c))
- judge group membership, guard queries, and tighten trash and scope lists ([#23](https://github.com/xtr-dev/payload-permissions/issues/23)) ([f12fe94](https://github.com/xtr-dev/payload-permissions/commit/f12fe943b343ddaa6bcb4855297885ec28c60284))
- close the findings of the confirming review ([#22](https://github.com/xtr-dev/payload-permissions/issues/22)) ([f162060](https://github.com/xtr-dev/payload-permissions/commit/f1620606311f406005933cac4407b5de5c7e174c))
- apply the documentation reviews, and reword the texts the plugin shows ([#10](https://github.com/xtr-dev/payload-permissions/issues/10)) ([d2f90bc](https://github.com/xtr-dev/payload-permissions/commit/d2f90bc5ed40e332af0896ef69cbf964c35ceb1c))
- show capability lists as text in list views and whole names in the picker ([#9](https://github.com/xtr-dev/payload-permissions/issues/9)) ([fa3161f](https://github.com/xtr-dev/payload-permissions/commit/fa3161f829840617a15e835a556e7cbe386b3e32))
- scoped creators can create from the admin panel, and four smaller findings ([#7](https://github.com/xtr-dev/payload-permissions/issues/7)) ([412bc10](https://github.com/xtr-dev/payload-permissions/commit/412bc1016d8cb484b6d257d0bdd76350248606e6))
- let an update repeat the scopes its document is already in ([#6](https://github.com/xtr-dev/payload-permissions/issues/6)) ([103f03f](https://github.com/xtr-dev/payload-permissions/commit/103f03f4132a95f63a83fd54408f7b2e441b4eff))
- always give the first admin-panel user the first-user role ([#5](https://github.com/xtr-dev/payload-permissions/issues/5)) ([2ef480b](https://github.com/xtr-dev/payload-permissions/commit/2ef480bfe3bc3359cdf9246d0e6737b055ea8906))
- refuse undeclared actions in perms.crud and enforce ([#4](https://github.com/xtr-dev/payload-permissions/issues/4)) ([b5deaaa](https://github.com/xtr-dev/payload-permissions/commit/b5deaaa9220b648b69590812f2081237df6a0324))
- require Payload 3.50, where a version restore runs the write rules ([#3](https://github.com/xtr-dev/payload-permissions/issues/3)) ([1374e1f](https://github.com/xtr-dev/payload-permissions/commit/1374e1ff7d61f9a0b42a0454c153b89a9eb6306a))
- decide writes to roles and grants from the stored roles ([#2](https://github.com/xtr-dev/payload-permissions/issues/2)) ([f730081](https://github.com/xtr-dev/payload-permissions/commit/f73008186202cada778e5b60bf257c0abbd1fbaf))
- close the bypasses found in review ([f052ca6](https://github.com/xtr-dev/payload-permissions/commit/f052ca6fd8715b4d392de2de50608ff7e7f47857))
- check moves in a hook, delete grants only after a real delete, need Payload 3.41 ([6997e41](https://github.com/xtr-dev/payload-permissions/commit/6997e412faf31f81e3c083a8c52ed15be7377894))

### Other
- require Node.js ^22.23.5, ^24.22.3 or >=26.13.1 ([#14](https://github.com/xtr-dev/payload-permissions/issues/14)) ([2db0f6f](https://github.com/xtr-dev/payload-permissions/commit/2db0f6f74d8a72fe96e77197249c3cde9578a876))
- **deps:** clear the open Dependabot alerts and move to vitest 5 on Node 22 ([#13](https://github.com/xtr-dev/payload-permissions/issues/13)) ([ff26c8b](https://github.com/xtr-dev/payload-permissions/commit/ff26c8b5d26419090b8855eeb07809ae6a3c7eb1))
- give pr.yml no default token permissions and add Dependabot configuration ([#11](https://github.com/xtr-dev/payload-permissions/issues/11)) ([35404a6](https://github.com/xtr-dev/payload-permissions/commit/35404a669e5689a344594895c4ad804409a137d9))
- bring the README up to the family standard ([#1](https://github.com/xtr-dev/payload-permissions/issues/1)) ([ec7cbb5](https://github.com/xtr-dev/payload-permissions/commit/ec7cbb575ff515241d0544d5895f33e921a32910))
- explain public sign-up and test host sign-up endpoints ([bbfa26f](https://github.com/xtr-dev/payload-permissions/commit/bbfa26f0237b1a0ab7323bc0218ad6a5b98fc806))
- say what the second check context is for ([8ea5612](https://github.com/xtr-dev/payload-permissions/commit/8ea5612a2e47f1bddfe7ed7ebb7dd6166f60e7ec))
- skip tests that need a second instance where the MongoDB adapter allows one ([8878866](https://github.com/xtr-dev/payload-permissions/commit/88788669eee4595d0d50754c57c26b3a29d56645))
- README, contributing guide and the design of groups and containers ([adebfa5](https://github.com/xtr-dev/payload-permissions/commit/adebfa501e3dcb28d8a58eb803fe76b6baa80baf))
- dev app, sibling recipes, workflows, knip and the packed-exports check ([e100cd0](https://github.com/xtr-dev/payload-permissions/commit/e100cd0761e594b1203ed3af5f1b3476198a2120))
