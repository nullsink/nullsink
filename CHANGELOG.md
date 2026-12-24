# Changelog

## [1.32.2](https://github.com/nullsink/nullsink/compare/v1.32.1...v1.32.2) (2026-12-24)

### Bug Fixes

* **funding:** apply consistent header and cache policies ([a352f33](https://github.com/nullsink/nullsink/commit/a352f330da4fd79e1642d6d8c186f0f59e39612c))
* **monitor:** isolate Monero Tor retries across checks ([fe9b5bb](https://github.com/nullsink/nullsink/commit/fe9b5bb74dc007a3a5d9075322937a379bc4ae42))

## [1.32.1](https://github.com/nullsink/nullsink/compare/v1.32.0...v1.32.1) (2026-12-22)

### Bug Fixes

* **proxy:** validate timer settings before taking over the ledger ([2d66611](https://github.com/nullsink/nullsink/commit/2d66611d6d318bad3194257c53de90890ab9f2cd))
* **payments:** preserve address quote deadlines across restarts ([4652b01](https://github.com/nullsink/nullsink/commit/4652b01a1bbfde1ff0e495151dbce90320f76a33))
* **monero:** defer order cleanup until the wallet catches up ([fa9435b](https://github.com/nullsink/nullsink/commit/fa9435be94c9a9d4695d19d75916a03ff9fddac5))
* **deploy:** preserve rollback check results in Bash exit traps ([da9ac88](https://github.com/nullsink/nullsink/commit/da9ac884b8db8b070d5be1d03e566593c3804138))

### Documentation

* make GitHub the home for nullsink development ([51f3e12](https://github.com/nullsink/nullsink/commit/51f3e126d4b93b497bf8443d2aaca110d2bb7641))

### Maintenance

* **release:** support GitHub downloads and validate release metadata ([1b601f1](https://github.com/nullsink/nullsink/commit/1b601f1d6ec932ccf4e066ce410adf23b3f6e97b))
* **release:** gate manual signing and publication on protected main ([af6071f](https://github.com/nullsink/nullsink/commit/af6071f3a128d4e82757516b27238d4ba1c543a4))

## [1.32.0](https://gitlab.com/c99e/nullsink/-/compare/v1.31.0...v1.32.0) (2026-12-22)

### Features

* **gateway:** let operators request a replica before sealing chat ([e8bf7bd](https://gitlab.com/c99e/nullsink/-/commit/e8bf7bdbe63566956a17eecd53bdbcf3b2444a91))

### Bug Fixes

* **gateway:** accept Tinfoil usage counts with a pinned model ([baba820](https://gitlab.com/c99e/nullsink/-/commit/baba82010b3f8647e7eeb12186897b2fbf8f2d4a))

### Maintenance

* **pricing:** sync prices from models.dev ([ad0a2f4](https://gitlab.com/c99e/nullsink/-/commit/ad0a2f4b318b2b0881543457252bc043c8a22f60))

## [1.31.0](https://gitlab.com/c99e/nullsink/-/compare/v1.30.2...v1.31.0) (2026-12-17)

### Features

* **examples:** verify a direct-to-model Tinfoil replica ([0e61514](https://gitlab.com/c99e/nullsink/-/commit/0e61514d229906d4c40deb15b1638e573b5e2fb5))
* **proxy:** add an operator-only sealed Tinfoil gateway ([46dcb36](https://gitlab.com/c99e/nullsink/-/commit/46dcb36f956c2bfdf2ada63db91ba89ea41624d7))
* **sealed:** support Tinfoil Go v0.18.3 and hybrid encryption ([6e0004a](https://gitlab.com/c99e/nullsink/-/commit/6e0004ab877117b47cdb729f676fde08874c7111))
* **sealed:** honor per-request output limits on the model gateway ([9adb132](https://gitlab.com/c99e/nullsink/-/commit/9adb13230f36aa2c576058f55aef4f7a662a3036))
* **sealed:** bound unresolved gateway attempts in the ledger ([af63bb3](https://gitlab.com/c99e/nullsink/-/commit/af63bb357e5de8434a8b513956befbfc607a2664))

### Bug Fixes

* **billing:** price token-only receipts on the sealed gateway ([b90b442](https://gitlab.com/c99e/nullsink/-/commit/b90b442998d021a5f276c6f8ec6357b458eb0dbd))
* **sealed:** pause on gateway recovery and limit client reroutes ([74d51b5](https://gitlab.com/c99e/nullsink/-/commit/74d51b5dd91cc55da593aab07953af4cd6446d19))

### Maintenance

* upgrade Bun to 1.4.4 ([8708f95](https://gitlab.com/c99e/nullsink/-/commit/8708f956da90af1372c8eafa948e24267b492e67))
* **release:** classify price syncs and version bumps as maintenance ([f7cd6ca](https://gitlab.com/c99e/nullsink/-/commit/f7cd6cad8551470581cc6f2135ca1c97630c0521))

## [1.30.2](https://gitlab.com/c99e/nullsink/-/compare/v1.30.1...v1.30.2) (2026-12-16)

### Bug Fixes

* **pricing:** restore price sync and support GPT-6.3 Astra ([ff9fa75](https://gitlab.com/c99e/nullsink/-/commit/ff9fa75f8249e1b3cba88f3ed744f4d237583842))

## [1.30.1](https://gitlab.com/c99e/nullsink/-/compare/v1.30.0...v1.30.1) (2026-12-05)

### Bug Fixes

* **pricing:** sync prices from models.dev ([02e9ba9](https://gitlab.com/c99e/nullsink/-/commit/02e9ba929e38594968a52c438f65d717f09de5d4))

## [1.30.0](https://gitlab.com/c99e/nullsink/-/compare/v1.29.0...v1.30.0) (2026-12-05)

### Features

* **proxy:** count sealed dispatches and confirmed debits ([84ec055](https://gitlab.com/c99e/nullsink/-/commit/84ec055a3c44262d87e5519ec60f6b99245c69a1))

## [1.29.0](https://gitlab.com/c99e/nullsink/-/compare/v1.28.2...v1.29.0) (2026-11-28)

### Features

* **proxy:** add operator-only sealed Tinfoil transport ([dd56854](https://gitlab.com/c99e/nullsink/-/commit/dd56854ef453ef0b16b63a084ebc011128fbffbc))
* **proxy:** settle sealed Tinfoil requests from provider usage ([2838fe4](https://gitlab.com/c99e/nullsink/-/commit/2838fe43113603a2fbd8d7acffc026ff8f48ab48))

## [1.28.2](https://gitlab.com/c99e/nullsink/-/compare/v1.28.1...v1.28.2) (2026-11-25)

### Bug Fixes

* **pricing:** guard retired GPT-4o snapshot during price sync ([f993597](https://gitlab.com/c99e/nullsink/-/commit/f99359765d6e9fbc3d5f18450f1bf361cc9aba74))
* **pricing:** sync prices from models.dev ([f57ec1c](https://gitlab.com/c99e/nullsink/-/commit/f57ec1c56132c1fb2bb5f1d7da3c4e2a3592679b))
* **pricing:** verify GPT-6.2 healthcare rates during sync ([88ffbe0](https://gitlab.com/c99e/nullsink/-/commit/88ffbe0af7743b899b7ed75c8b0f433087caf83a))
* **pricing:** sync prices from models.dev ([cbdc102](https://gitlab.com/c99e/nullsink/-/commit/cbdc102414157341331c85382c22d82d0aa4f10f))

## [1.28.1](https://gitlab.com/c99e/nullsink/-/compare/v1.28.0...v1.28.1) (2026-11-18)

### Bug Fixes

* **pricing:** sync prices from models.dev ([9125200](https://gitlab.com/c99e/nullsink/-/commit/912520049146c69c09eab8c1206a801c93518208))
* **pricing:** sync prices from models.dev ([07a7cbc](https://gitlab.com/c99e/nullsink/-/commit/07a7cbc8d18b9832eaaf562205571e76298d3538))
* **pricing:** verify GPT-6.2 context tiers ([453632e](https://gitlab.com/c99e/nullsink/-/commit/453632e4712b21f00cb22165c2a708332fd0d853))
* **pricing:** sync prices from models.dev ([d19b9d1](https://gitlab.com/c99e/nullsink/-/commit/d19b9d1871dd8020235354c0defaab4767344310))
* **openai:** reject 12-hour Responses cache writes ([a6a59f0](https://gitlab.com/c99e/nullsink/-/commit/a6a59f096e4c1fd5af5504db7e3dd60fd829ae79))
* **openai:** explain cache lifetime errors and verify standard rates ([cf1cf6c](https://gitlab.com/c99e/nullsink/-/commit/cf1cf6c1ad623b14f7a5a84fcbfb4e6c2a8612fa))

## [1.28.0](https://gitlab.com/c99e/nullsink/-/compare/v1.27.4...v1.28.0) (2026-11-10)

### Features

* **billing:** support Anthropic fast mode ([8742107](https://gitlab.com/c99e/nullsink/-/commit/874210797c14cd31c8c7d57f534f75a410eee367))

## [1.27.4](https://gitlab.com/c99e/nullsink/-/compare/v1.27.3...v1.27.4) (2026-11-10)

### Bug Fixes

* **pricing:** sync prices from models.dev ([a13f56e](https://gitlab.com/c99e/nullsink/-/commit/a13f56e0a8f9853664dd4ae1cb208dec032fdc03))
* **billing:** reject Anthropic fast mode ([b14fa9d](https://gitlab.com/c99e/nullsink/-/commit/b14fa9d0488d2078642b31177f2a90d44bed07b6))

## [1.27.3](https://gitlab.com/c99e/nullsink/-/compare/v1.27.2...v1.27.3) (2026-11-08)

### Bug Fixes

* **pricing:** sync prices from models.dev ([5aaa679](https://gitlab.com/c99e/nullsink/-/commit/5aaa6793accfb55af61bbf1590c8d62748ed50e4))

## [1.27.2](https://gitlab.com/c99e/nullsink/-/compare/v1.27.1...v1.27.2) (2026-11-04)

### Bug Fixes

* **pricing:** verify GPT-6.1 Terra rates and restore price sync ([4d21f40](https://gitlab.com/c99e/nullsink/-/commit/4d21f406904839c8489036f6ccab92f1bad5e637))
* **pricing:** sync prices from models.dev ([86c1ee2](https://gitlab.com/c99e/nullsink/-/commit/86c1ee26529d3b1c49caf28d813432413e406acf))

## [1.27.1](https://gitlab.com/c99e/nullsink/-/compare/v1.27.0...v1.27.1) (2026-10-26)

### Bug Fixes

* **deploy:** allow longer Monero wallet startup ([99f3878](https://gitlab.com/c99e/nullsink/-/commit/99f38780875daf405e6cc577567af7789bd033da))
* **lightning:** qualify LND 0.21.4 and monitor its pin ([10d8893](https://gitlab.com/c99e/nullsink/-/commit/10d8893c6cd318f19c3b99e1381e504362c100d5))
* **deploy:** update Monero pin to 0.18.5.4 ([da3f3f4](https://gitlab.com/c99e/nullsink/-/commit/da3f3f4403a8e99ca040da00e3731c1b58d6fb4b))
* **deploy:** update tinfoil-proxy pin to v0.2.8 ([e3719b7](https://gitlab.com/c99e/nullsink/-/commit/e3719b7ce967a8aa061f097166ef6aea4b806cc9))

## [1.27.0](https://gitlab.com/c99e/nullsink/-/compare/v1.26.1...v1.27.0) (2026-10-23)

### Features

* **site:** add Telegram support to footer ([37540ef](https://gitlab.com/c99e/nullsink/-/commit/37540ef7c26d15611d690085889c0481aa4ad223))

### Bug Fixes

* **pricing:** sync prices from models.dev ([a27717a](https://gitlab.com/c99e/nullsink/-/commit/a27717a16838db4f3cb37f12c0faba14de782911))
* **deploy:** update Monero pin to 0.18.5.3 ([cf9ed2b](https://gitlab.com/c99e/nullsink/-/commit/cf9ed2b991dc592b66374aead145129b6efa1a66))

## [1.26.1](https://gitlab.com/c99e/nullsink/-/compare/v1.26.0...v1.26.1) (2026-10-17)

### Bug Fixes

* **auth:** reject conflicting customer credentials consistently ([41ea91b](https://gitlab.com/c99e/nullsink/-/commit/41ea91bdf1a19ef9c17f8b277f2d1494edb092b0))
* **billing:** charge billable Anthropic upfront refusals ([5bcb14a](https://gitlab.com/c99e/nullsink/-/commit/5bcb14ac4a236d3b98edeacef3dc3816c781e9e9))

### Documentation

* **infra:** clarify Ansible controller and WireGuard recovery setup ([04076b6](https://gitlab.com/c99e/nullsink/-/commit/04076b62277a04a3d497baad44c4b7800afb550c))

## [1.26.0](https://gitlab.com/c99e/nullsink/-/compare/v1.25.2...v1.26.0) (2026-10-11)

### Features

* **infra:** support private origins and local release checks ([c1b3ee9](https://gitlab.com/c99e/nullsink/-/commit/c1b3ee9147358d31a6cedbb357be95699adad3c1))

## [1.25.2](https://gitlab.com/c99e/nullsink/-/compare/v1.25.1...v1.25.2) (2026-10-11)

### Bug Fixes

* **ops:** harden setup and edge configuration ([e10b0a2](https://gitlab.com/c99e/nullsink/-/commit/e10b0a27eed1f58a0558163e8b78141e3dd40906))

## [1.25.1](https://gitlab.com/c99e/nullsink/-/compare/v1.25.0...v1.25.1) (2026-10-11)

### Bug Fixes

* **pricing:** sync Haiku 5.5 context tiers ([6ec59ff](https://gitlab.com/c99e/nullsink/-/commit/6ec59ff9edc254f756298b16235ba03035434411))

## [1.25.0](https://gitlab.com/c99e/nullsink/-/compare/v1.24.0...v1.25.0) (2026-10-07)

### Features

* **deploy:** preserve infrastructure-owned host configuration ([25f4a7c](https://gitlab.com/c99e/nullsink/-/commit/25f4a7c68fd1bf0587e28591278acf527fca13b3))
* **infra:** configure dedicated Caddy edges with Ansible ([121ad25](https://gitlab.com/c99e/nullsink/-/commit/121ad25849d2b39ba07af863164f5951d38fc983))
* **deploy:** verify signed release assets before installation ([4b564b9](https://gitlab.com/c99e/nullsink/-/commit/4b564b9a99fa1c4d4b2e7578ae1c968962142d56))
* **infra:** deploy verified website releases to edges ([74973b9](https://gitlab.com/c99e/nullsink/-/commit/74973b98702840b2755ebdc02988c8c986404ef0))
* **infra:** configure edge networking and private API ingress ([3c42c0a](https://gitlab.com/c99e/nullsink/-/commit/3c42c0aa51e0dcb703ca98ae46c1f6e9720eb805))

### Bug Fixes

* **deploy:** drain admitted control jobs ([85fcce7](https://gitlab.com/c99e/nullsink/-/commit/85fcce7291dd623ed41bfa6be706b7ac373ddfea))
* **deploy:** bound control job draining and preserve admitted work ([91b0a0e](https://gitlab.com/c99e/nullsink/-/commit/91b0a0e056c763827acec538a02c89760aa3c6aa))
* **deploy:** validate timer rollback state before activation ([cbae47b](https://gitlab.com/c99e/nullsink/-/commit/cbae47baebaae98052dd3bac49f5bcf014b89f97))

### Documentation

* **ops:** clarify host operations and configuration ownership ([eb71e83](https://gitlab.com/c99e/nullsink/-/commit/eb71e83fbf84d3ce83339860e01a042bb0b4039f))

## [1.24.0](https://gitlab.com/c99e/nullsink/-/compare/v1.23.0...v1.24.0) (2026-09-30)

### Features

* **openai:** support GPT-6.1 Sol ([4eaca8e](https://gitlab.com/c99e/nullsink/-/commit/4eaca8eb7631ab27edbfb1cabfce11a52d842ab5))

## [1.23.0](https://gitlab.com/c99e/nullsink/-/compare/v1.22.4...v1.23.0) (2026-09-29)

### Features

* **backups:** add verified B2 uploads ([6f418d9](https://gitlab.com/c99e/nullsink/-/commit/6f418d9d6a2fb589e2ebc71c6ea28a590a368d50))

## [1.22.4](https://gitlab.com/c99e/nullsink/-/compare/v1.22.3...v1.22.4) (2026-09-29)

### Bug Fixes

* **pricing:** exclude inaccessible Daybreak aliases ([d79df2f](https://gitlab.com/c99e/nullsink/-/commit/d79df2f75e8ef1063267db1a64ae754b1a682126))
* **pricing:** sync prices from models.dev ([e59f18c](https://gitlab.com/c99e/nullsink/-/commit/e59f18c6fcf6c2224f0262f86994358bdfeca93c))

## [1.22.3](https://gitlab.com/c99e/nullsink/-/compare/v1.22.2...v1.22.3) (2026-09-23)

### Bug Fixes

* **pricing:** add verified GPT-6 Sol and Luna rates ([3881cef](https://gitlab.com/c99e/nullsink/-/commit/3881cef57e95aeb8de1c23f978cdaa6e315565b5))

## [1.22.2](https://gitlab.com/c99e/nullsink/-/compare/v1.22.1...v1.22.2) (2026-09-22)

### Bug Fixes

* **pricing:** sync prices from models.dev ([c06b2e3](https://gitlab.com/c99e/nullsink/-/commit/c06b2e3e81876a7840e44834e058d9d309988555))

## [1.22.1](https://gitlab.com/c99e/nullsink/-/compare/v1.22.0...v1.22.1) (2026-09-17)

### Bug Fixes

* **site:** lead homepage copy with privacy-first API access ([d64b065](https://gitlab.com/c99e/nullsink/-/commit/d64b065e78d640732d778b2d2438689969486626))

## [1.22.0](https://gitlab.com/c99e/nullsink/-/compare/v1.21.0...v1.22.0) (2026-09-17)

### Features

* **site:** add an interactive trust model diagram ([dd07834](https://gitlab.com/c99e/nullsink/-/commit/dd0783428a9822241488a310a3f7531b623f87f5))

### Bug Fixes

* **site:** align API docs typography and link styling ([bbc1060](https://gitlab.com/c99e/nullsink/-/commit/bbc1060eaf0c29fcf03aeb68913bcf9ad3bbc5be))

## [1.21.0](https://gitlab.com/c99e/nullsink/-/compare/v1.20.6...v1.21.0) (2026-09-16)

### Features

* **api:** expose confirmed billing outcomes on transport errors ([ff8a40a](https://gitlab.com/c99e/nullsink/-/commit/ff8a40a0f7b3c70a2b5c878b98615c4631e03fb9))

### Bug Fixes

* **site:** clarify accountless access and trust boundaries ([46a8d04](https://gitlab.com/c99e/nullsink/-/commit/46a8d0444632b37a5391c8356fc73a26c85efcdf))
* **site:** step funding amounts by one dollar ([b3c0086](https://gitlab.com/c99e/nullsink/-/commit/b3c00867101fbe5aea97fee5d07472b0d45be7a8))
* **errors:** align retry advice and funding recovery ([77f74da](https://gitlab.com/c99e/nullsink/-/commit/77f74da04d6aa7321c907ad58b07ba478ace86e6))

## [1.20.6](https://gitlab.com/c99e/nullsink/-/compare/v1.20.5...v1.20.6) (2026-09-16)

### Bug Fixes

* **site:** prevent funding hint flashes during refresh ([5c40001](https://gitlab.com/c99e/nullsink/-/commit/5c40001bc639d9301a3b8f71d5cd9d484ce5e36d))
* **pricing:** sync prices from models.dev ([31f6859](https://gitlab.com/c99e/nullsink/-/commit/31f6859b20d416f66993a24bf9b4c088f94e206b))

## [1.20.5](https://gitlab.com/c99e/nullsink/-/compare/v1.20.4...v1.20.5) (2026-09-15)

### Bug Fixes

* **site:** remove loaded funding placeholders ([b384ae8](https://gitlab.com/c99e/nullsink/-/commit/b384ae85f3835a5ea22fe95aeb3f289ffec1955b))

## [1.20.4](https://gitlab.com/c99e/nullsink/-/compare/v1.20.3...v1.20.4) (2026-09-15)

### Bug Fixes

* **lightning:** tolerate brief sync gaps and refresh checkout availability ([264d44c](https://gitlab.com/c99e/nullsink/-/commit/264d44c54a5a65ab61cfbcdfee701de758216005))

## [1.20.3](https://gitlab.com/c99e/nullsink/-/compare/v1.20.2...v1.20.3) (2026-09-15)

### Bug Fixes

* **pricing:** sync prices from models.dev ([0b195bd](https://gitlab.com/c99e/nullsink/-/commit/0b195bdc160f253190cffb021a6b42ea75e845b8))

## [1.20.2](https://gitlab.com/c99e/nullsink/-/compare/v1.20.1...v1.20.2) (2026-09-13)

### Bug Fixes

* **lightning:** use native block notifications and clarify sync failures ([f5d550d](https://gitlab.com/c99e/nullsink/-/commit/f5d550de0c10bbfa329e849fb3806bce0b1d3f12))

## [1.20.1](https://gitlab.com/c99e/nullsink/-/compare/v1.20.0...v1.20.1) (2026-09-12)

### Bug Fixes

* **site:** publish Lightning launch article ([565033d](https://gitlab.com/c99e/nullsink/-/commit/565033dc711d157783eb687d60fd5f2859dba9e7))

## [1.20.0](https://gitlab.com/c99e/nullsink/-/compare/v1.19.1...v1.20.0) (2026-09-12)

### Features

* **site:** add Articles and Lightning announcement ([0727a7e](https://gitlab.com/c99e/nullsink/-/commit/0727a7ebc1b64f8c52ea646f77af30193ca3006f))
* **payments:** allow 45 minutes to pay Lightning invoices ([28f0cd7](https://gitlab.com/c99e/nullsink/-/commit/28f0cd7419239cc2e6f3dafd4a7aa1340dc78d51))

### Bug Fixes

* **pricing:** sync prices from models.dev ([50b4a0a](https://gitlab.com/c99e/nullsink/-/commit/50b4a0acab28925139536f29bf9db2121f0d518e))
* **fund:** display Lightning payment amounts in sats ([ef889fa](https://gitlab.com/c99e/nullsink/-/commit/ef889facd3dafd1903b693c323b1d320c7ad86c7))
* **site:** simplify funding choices and footer layout ([513f35b](https://gitlab.com/c99e/nullsink/-/commit/513f35bebf57a00ea70d605b6a29032210d4e187))

## [1.19.1](https://gitlab.com/c99e/nullsink/-/compare/v1.19.0...v1.19.1) (2026-09-12)

### Bug Fixes

* **billing:** explain holds in insufficient balance errors ([7925358](https://gitlab.com/c99e/nullsink/-/commit/792535871726c74195cb484c75ced9de320051f8))
* **fund:** mark Lightning payments as beta ([f7fb221](https://gitlab.com/c99e/nullsink/-/commit/f7fb221a574b12ccd4ee0a2851f6608910e1b2cd))

## [1.19.0](https://gitlab.com/c99e/nullsink/-/compare/v1.18.0...v1.19.0) (2026-09-12)

### Features

* **lightning:** support invoice-funded credit ([849e0eb](https://gitlab.com/c99e/nullsink/-/commit/849e0ebe56c022ce427bbe7ff9da1f6dd1669565))

### Bug Fixes

* **billing:** refund upfront refusals and reject native web fetch ([6af2291](https://gitlab.com/c99e/nullsink/-/commit/6af2291f9675d4b1c691684e7d48cc9717dab86a))
* **pricing:** sync prices from models.dev ([b75d06d](https://gitlab.com/c99e/nullsink/-/commit/b75d06d910e4814ea0ebf7ce0683dc974c81c856))

## [1.18.0](https://gitlab.com/c99e/nullsink/-/compare/v1.17.1...v1.18.0) (2026-09-07)

### Features

* **metrics:** expose evidence for confirmed usage charges ([7ec368d](https://gitlab.com/c99e/nullsink/-/commit/7ec368df7a3b070a2086fa45340074f9f2f5b1ad))

### Bug Fixes

* **metering:** preserve partial usage evidence ([48f75f9](https://gitlab.com/c99e/nullsink/-/commit/48f75f9b0377bce13e085ab318b3916a51501ca4))
* **metering:** preserve nullable usage compatibility ([166d7cd](https://gitlab.com/c99e/nullsink/-/commit/166d7cdc864ff070958800330e235074251d0674))
* **metering:** retain terminal usage across interrupted streams ([9cd6103](https://gitlab.com/c99e/nullsink/-/commit/9cd61038695d22f84f09eed487f65f5d45c31e29))
* **proxy:** allow Fable thinking binding beta ([b46b3c4](https://gitlab.com/c99e/nullsink/-/commit/b46b3c43166aba47171341a71e60608ff703f163))
* **metering:** reject unsupported native tool modes ([6c08efc](https://gitlab.com/c99e/nullsink/-/commit/6c08efc483d5e09032d775dd9440ba608f4fb9b0))

### Maintenance

* update metering branch with current main ([df255d3](https://gitlab.com/c99e/nullsink/-/commit/df255d3dc2019c00b7823ead4be5abea2f2d4034))
* update usage review against merged amount validation ([58d1d2d](https://gitlab.com/c99e/nullsink/-/commit/58d1d2db3b03ab5709faf3634dc5bdcf81764f7a))

## [1.17.1](https://gitlab.com/c99e/nullsink/-/compare/v1.17.0...v1.17.1) (2026-09-05)

### Bug Fixes

* **deploy:** preserve security headers on error responses ([40615d8](https://gitlab.com/c99e/nullsink/-/commit/40615d87c0e0bcf50b5ee172545da01984be77c1))

## [1.17.0](https://gitlab.com/c99e/nullsink/-/compare/v1.16.0...v1.17.0) (2026-09-05)

### Features

* **site:** add Markdown guides and Claude Code walkthrough ([3f1bd11](https://gitlab.com/c99e/nullsink/-/commit/3f1bd115b5b560a6c95821fe6cf12edeb219c499))

### Bug Fixes

* **pricing:** sync prices from models.dev ([2c5888b](https://gitlab.com/c99e/nullsink/-/commit/2c5888b3b5e8cd2429b643d547c736e8b6662e70))
* **pricing:** refresh model catalog and repair sync ([be658c5](https://gitlab.com/c99e/nullsink/-/commit/be658c5b596823e6470cec7e0113b17eec62abc7))
* **metering:** validate amounts before reserving credit ([b1e275f](https://gitlab.com/c99e/nullsink/-/commit/b1e275fc05d851784a2442eb897936b038fddd65))
* **metering:** validate request caps and execution modes ([439498c](https://gitlab.com/c99e/nullsink/-/commit/439498c0367295da2518c0b6b6a8c6f8abaf7459))
* **deploy:** repair pin checks and update Tinfoil proxy ([fe1af84](https://gitlab.com/c99e/nullsink/-/commit/fe1af846ab5d297168462cdc0c59ce599de9d4ac))

### Maintenance

* upgrade Bun to 1.4.2 and regenerate lockfile ([ca99fee](https://gitlab.com/c99e/nullsink/-/commit/ca99fee0f80373cf8a032d669909fba412a99c88))

## [1.16.0](https://gitlab.com/c99e/nullsink/-/compare/v1.15.4...v1.16.0) (2026-09-03)

### Features

* **observability:** classify partial streams ([f35b438](https://gitlab.com/c99e/nullsink/-/commit/f35b4385650eaa132e110dd4eb553d9cbfeaf0f2))

### Bug Fixes

* **site:** separate footer socials and term highlights ([c2b7f68](https://gitlab.com/c99e/nullsink/-/commit/c2b7f6819fb6851725b6d2805cadb3be66061212))
* **deploy:** bound release downloads ([a79bdc8](https://gitlab.com/c99e/nullsink/-/commit/a79bdc8815c5dc2be3ce2a4cd8029b77b48d1dcb))

## [1.15.4](https://gitlab.com/c99e/nullsink/-/compare/v1.15.3...v1.15.4) (2026-09-01)

### Bug Fixes

* **pricing:** sync prices from models.dev ([21385f0](https://gitlab.com/c99e/nullsink/-/commit/21385f06d1067edc8bb0783007ad6972916e9215))
* **site:** refine funding summary and rate note ([536b080](https://gitlab.com/c99e/nullsink/-/commit/536b08077c471409337ca071af400aa3410c5d6f))

## [1.15.3](https://gitlab.com/c99e/nullsink/-/compare/v1.15.2...v1.15.3) (2026-09-01)

### Bug Fixes

* **site:** harden static releases and simplify launch surfaces ([89e992a](https://gitlab.com/c99e/nullsink/-/commit/89e992a41f45a102177445696f8e4482e951aab0))

## [1.15.2](https://gitlab.com/c99e/nullsink/-/compare/v1.15.1...v1.15.2) (2026-08-30)

### Bug Fixes

* **site:** polish funding clarity and catalogue controls ([67e8eff](https://gitlab.com/c99e/nullsink/-/commit/67e8effd86b4b67f2cb0b0f7fbdf29b5caa90f86))

## [1.15.1](https://gitlab.com/c99e/nullsink/-/compare/v1.15.0...v1.15.1) (2026-08-28)

### Bug Fixes

* **deploy:** health-check legacy rollback targets ([9ab6c4e](https://gitlab.com/c99e/nullsink/-/commit/9ab6c4ee814a066d120eb6b3c8a32c62a6e5ddd3))

## [1.15.0](https://gitlab.com/c99e/nullsink/-/compare/v1.14.7...v1.15.0) (2026-08-28)

### Features

* **site:** launch the terminal static site ([9994ff6](https://gitlab.com/c99e/nullsink/-/commit/9994ff640d12db440c8b72afd49bbffd04f72452))

## [1.14.7](https://gitlab.com/c99e/nullsink/-/compare/v1.14.6...v1.14.7) (2026-08-25)

### Bug Fixes

* **pricing:** harden OpenAI standard billing ([1c05907](https://gitlab.com/c99e/nullsink/-/commit/1c059070f5cc199773f9fbd40cce63371f7939cb))

## [1.14.6](https://gitlab.com/c99e/nullsink/-/compare/v1.14.5...v1.14.6) (2026-08-25)

### Bug Fixes

* **pricing:** support context-tiered rate cards ([c5d809f](https://gitlab.com/c99e/nullsink/-/commit/c5d809f4680c8ec7a4cc3a63a65ca876ea272fd3))

## [1.14.5](https://gitlab.com/c99e/nullsink/-/compare/v1.14.4...v1.14.5) (2026-08-25)

### Bug Fixes

* **pricing:** sync GPT-5.6 Sol prices ([c912389](https://gitlab.com/c99e/nullsink/-/commit/c9123893aa77d20bf1af2e0be1e2e12c9b59d607))

## [1.14.4](https://gitlab.com/c99e/nullsink/-/compare/v1.14.3...v1.14.4) (2026-08-21)

### Bug Fixes

* **proxy:** strip upstream response cookies ([bffb171](https://gitlab.com/c99e/nullsink/-/commit/bffb171d00b511ac423a379b53b50c1da85d90b9))
* **pricing:** sync prices from models.dev ([164735f](https://gitlab.com/c99e/nullsink/-/commit/164735fde327648c9a1abf2fbed34b25252da3e4))

## [1.14.3](https://gitlab.com/c99e/nullsink/-/compare/v1.14.2...v1.14.3) (2026-08-20)

### Bug Fixes

* **ci:** install deploy test tools for price sync ([b25708c](https://gitlab.com/c99e/nullsink/-/commit/b25708cd363d21692f36b4a9fddf1ac777280bcc))
* **pricing:** sync prices from models.dev ([5d9e288](https://gitlab.com/c99e/nullsink/-/commit/5d9e28864ed28adb0153c804998d972d85750585))

## [1.14.2](https://gitlab.com/c99e/nullsink/-/compare/v1.14.1...v1.14.2) (2026-08-19)

### Bug Fixes

* **ci:** complete GitLab release migration ([701f2dd](https://gitlab.com/c99e/nullsink/-/commit/701f2ddcdeec067b4a375718ed24cd2f78255dcc))
* **ci:** repair generated release workflow ([8f9ca65](https://gitlab.com/c99e/nullsink/-/commit/8f9ca65d8f6908d3335ec6280ea60d5dc8c24085))

## [1.14.1](https://github.com/nullsink/nullsink/compare/v1.14.0...v1.14.1) (2026-08-15)


### Bug Fixes

* **observability:** clarify streaming timeouts ([#179](https://github.com/nullsink/nullsink/issues/179)) ([d9bfdbd](https://github.com/nullsink/nullsink/commit/d9bfdbdaa0abc3f11f7918444519e911c691e3cf))


### Maintenance

* **deploy:** retire ledger migration bridge ([#181](https://github.com/nullsink/nullsink/issues/181)) ([2e668e6](https://github.com/nullsink/nullsink/commit/2e668e64196659dac2461071be347908841d0add))
* **deploy:** update pinned runtime dependencies ([#183](https://github.com/nullsink/nullsink/issues/183)) ([9305077](https://github.com/nullsink/nullsink/commit/93050779140d94ed1e07236d523d7c7b28f1afba))

## [1.14.0](https://github.com/nullsink/nullsink/compare/v1.13.2...v1.14.0) (2026-08-13)


### Features

* add replay-safe ledger sessions ([#168](https://github.com/nullsink/nullsink/issues/168)) ([7cf4d00](https://github.com/nullsink/nullsink/commit/7cf4d000fe134ccf1f98a657596f8f0ed026a445))
* extract dedicated ledger service ([#169](https://github.com/nullsink/nullsink/issues/169)) ([1edac45](https://github.com/nullsink/nullsink/commit/1edac453fbcf34b321e86fda1c640eb7d546af5e))
* **tinfoil:** use input-token counts for holds ([#175](https://github.com/nullsink/nullsink/issues/175)) ([8f69781](https://github.com/nullsink/nullsink/commit/8f69781d055d8e49447e157b1e2bdc5699bcd02d))


### Bug Fixes

* **client:** refresh Tinfoil model examples ([#173](https://github.com/nullsink/nullsink/issues/173)) ([966fd98](https://github.com/nullsink/nullsink/commit/966fd981c0709d83a81f8366204eea4b74e1ce63))
* **deploy:** make release activation ownership-safe ([#159](https://github.com/nullsink/nullsink/issues/159)) ([83d70a7](https://github.com/nullsink/nullsink/commit/83d70a74820c7c9f16933ebd925744de82805494))
* drain edge alongside proxy cutover ([#178](https://github.com/nullsink/nullsink/issues/178)) ([5ac0e04](https://github.com/nullsink/nullsink/commit/5ac0e0402edcde59f6e34282178f921e76a24438))
* **pricing:** sync prices from models.dev ([#164](https://github.com/nullsink/nullsink/issues/164)) ([055bfbb](https://github.com/nullsink/nullsink/commit/055bfbb44076e40b3e8ff3fc7b5d6aaddc2dc7eb))
* **pricing:** sync prices from models.dev ([#176](https://github.com/nullsink/nullsink/issues/176)) ([0f64d7f](https://github.com/nullsink/nullsink/commit/0f64d7f7d8e8e2644e435c2fa816f5ec71a6fae1))
* relay actionable upstream errors ([#170](https://github.com/nullsink/nullsink/issues/170)) ([cf9d34d](https://github.com/nullsink/nullsink/commit/cf9d34d239e084c28bf14aff24541c7bdafb66ba))
* **release:** orient manual v1.13.1 boundary ([#172](https://github.com/nullsink/nullsink/issues/172)) ([19795c9](https://github.com/nullsink/nullsink/commit/19795c945dc270bb19ee4dbfa1809ebe3e8e608f))


### Refactoring

* **deploy:** remove app-box bitcoind ([#161](https://github.com/nullsink/nullsink/issues/161)) ([4e8d10b](https://github.com/nullsink/nullsink/commit/4e8d10b57eddb944a17a1ee1e92cf38774ca2ee1))
* prepare async ledger boundary ([#167](https://github.com/nullsink/nullsink/issues/167)) ([d010689](https://github.com/nullsink/nullsink/commit/d0106893e65c786a9b486e69c8c9d71dbbc36c9d))


### Documentation

* mark service isolation shipped ([#166](https://github.com/nullsink/nullsink/issues/166)) ([94ae338](https://github.com/nullsink/nullsink/commit/94ae3388f3eff5dc7e8fcfd64ed005ee8e989278))


### Maintenance

* **main:** record v1.13.1 pricing release ([#171](https://github.com/nullsink/nullsink/issues/171)) ([b75b7ac](https://github.com/nullsink/nullsink/commit/b75b7ac9ff8ad7f5365101915dfee84139ef3da1))
* **main:** record v1.13.2 model catalog release ([#174](https://github.com/nullsink/nullsink/issues/174)) ([b9749cf](https://github.com/nullsink/nullsink/commit/b9749cf37606b43e226eebb7336498174dc3654d))

## [1.13.2](https://github.com/nullsink/nullsink/compare/v1.13.1...v1.13.2) (2026-08-12)


### Bug Fixes

* **client:** refresh Tinfoil model examples ([#173](https://github.com/nullsink/nullsink/issues/173)) ([966fd98](https://github.com/nullsink/nullsink/commit/966fd981c0709d83a81f8366204eea4b74e1ce63))

## [1.13.1](https://github.com/nullsink/nullsink/compare/v1.13.0...v1.13.1) (2026-08-12)


### Bug Fixes

* **pricing:** refresh the committed model catalogue from models.dev ([055bfbb](https://github.com/nullsink/nullsink/commit/055bfbb44076e40b3e8ff3fc7b5d6aaddc2dc7eb))

## [1.13.0](https://github.com/nullsink/nullsink/compare/v1.12.0...v1.13.0) (2026-08-09)


### Features

* **deploy:** isolate service privileges ([#155](https://github.com/nullsink/nullsink/issues/155)) ([e782dc7](https://github.com/nullsink/nullsink/commit/e782dc7d77e8dda3d1b436c3e784f86f799670f2))


### Bug Fixes

* **deploy:** close staging isolation gaps ([#157](https://github.com/nullsink/nullsink/issues/157)) ([27a8654](https://github.com/nullsink/nullsink/commit/27a865486df4fc3c2b398496ef410671a0c9b6a8))
* **pricing:** handle model retirements in price sync ([#156](https://github.com/nullsink/nullsink/issues/156)) ([9b4eb08](https://github.com/nullsink/nullsink/commit/9b4eb080fde7e2bbf5d38deec60fea474b3a081c))
* **pricing:** sync prices from models.dev ([#158](https://github.com/nullsink/nullsink/issues/158)) ([052af03](https://github.com/nullsink/nullsink/commit/052af03fbb6e0f8560b404cd16f417b9a45ac430))


### Refactoring

* **deploy:** make billing storage paths explicit ([#154](https://github.com/nullsink/nullsink/issues/154)) ([e56711d](https://github.com/nullsink/nullsink/commit/e56711d8cc38bc6dd1e2804846f941e46775a775))


### Documentation

* mark Step 3 partial shipped ([#152](https://github.com/nullsink/nullsink/issues/152)) ([8535bfb](https://github.com/nullsink/nullsink/commit/8535bfb44aab200af86103b9004f156810c83954))

## [1.12.0](https://github.com/nullsink/nullsink/compare/v1.11.5...v1.12.0) (2026-08-04)


### Features

* **architecture:** retire operator writes and narrow live reads ([#141](https://github.com/nullsink/nullsink/issues/141)) ([3d6887c](https://github.com/nullsink/nullsink/commit/3d6887c6c818a1d3fea37439cb68736343dd8060))

## [1.11.5](https://github.com/nullsink/nullsink/compare/v1.11.4...v1.11.5) (2026-08-04)


### Bug Fixes

* make failure billing evidence-based ([#148](https://github.com/nullsink/nullsink/issues/148)) ([d803ca6](https://github.com/nullsink/nullsink/commit/d803ca66981420b7bca82b408767bb76d7fe1909))
* silence expected shutdown drain error ([#150](https://github.com/nullsink/nullsink/issues/150)) ([b0b91f0](https://github.com/nullsink/nullsink/commit/b0b91f07eb028826a300a1d524ba1ef2641f1b83))

## [1.11.4](https://github.com/nullsink/nullsink/compare/v1.11.3...v1.11.4) (2026-08-01)


### Bug Fixes

* **pricing:** make rate sync resilient to price changes ([#146](https://github.com/nullsink/nullsink/issues/146)) ([159c2e0](https://github.com/nullsink/nullsink/commit/159c2e0ff8167edfacc96433f98c1caab230e268))

## [1.11.3](https://github.com/nullsink/nullsink/compare/v1.11.2...v1.11.3) (2026-07-30)


### Bug Fixes

* show full balance precision ([#143](https://github.com/nullsink/nullsink/issues/143)) ([fa2ab11](https://github.com/nullsink/nullsink/commit/fa2ab11b71617067961b37df196d1e6284df9f94))
* **shutdown:** cancel upstream streams during drain ([#144](https://github.com/nullsink/nullsink/issues/144)) ([08f2d61](https://github.com/nullsink/nullsink/commit/08f2d61e35acd9be660799c24c6944d36b1721b3))
* **streams:** refund post-start upstream failures ([#140](https://github.com/nullsink/nullsink/issues/140)) ([1e3cf90](https://github.com/nullsink/nullsink/commit/1e3cf90a4a7ce752b2da4f9d70874a96024bd0df))


### Maintenance

* **deploy:** bump tinfoil-proxy to v0.1.9 ([#145](https://github.com/nullsink/nullsink/issues/145)) ([737351a](https://github.com/nullsink/nullsink/commit/737351aeb485f69f76531af6299ef8fa3f39fbca))

## [1.11.2](https://github.com/nullsink/nullsink/compare/v1.11.1...v1.11.2) (2026-07-27)


### Bug Fixes

* **auth:** accept bearer tokens on balance ([#137](https://github.com/nullsink/nullsink/issues/137)) ([bbd257f](https://github.com/nullsink/nullsink/commit/bbd257f32f9a5e749b30d9393efe3e4ab18fd777))

## [1.11.1](https://github.com/nullsink/nullsink/compare/v1.11.0...v1.11.1) (2026-07-26)


### Bug Fixes

* **pricing:** sync prices from models.dev ([#136](https://github.com/nullsink/nullsink/issues/136)) ([20e1cdf](https://github.com/nullsink/nullsink/commit/20e1cdf7182cc20687fb6a8d7801dd3cea75c696))


### Documentation

* mark backup collector operational ([#134](https://github.com/nullsink/nullsink/issues/134)) ([c10304f](https://github.com/nullsink/nullsink/commit/c10304f4035e4784efbc33c1f30613bf570dab22))

## [1.11.0](https://github.com/nullsink/nullsink/compare/v1.10.1...v1.11.0) (2026-07-24)


### Features

* **deploy:** add pull-only backup collector ([#132](https://github.com/nullsink/nullsink/issues/132)) ([54f40be](https://github.com/nullsink/nullsink/commit/54f40be435ae97eeb0ff368903174df2f8a2c0b1))

## [1.10.1](https://github.com/nullsink/nullsink/compare/v1.10.0...v1.10.1) (2026-07-23)


### Bug Fixes

* **deploy:** wait for credit socket readiness ([#129](https://github.com/nullsink/nullsink/issues/129)) ([5e4dd98](https://github.com/nullsink/nullsink/commit/5e4dd9891fcaf715559fd21d9a8c4e96da57c3f4))

## [1.10.0](https://github.com/nullsink/nullsink/compare/v1.9.1...v1.10.0) (2026-07-22)


### Features

* **deploy:** define backup and financial egress ([#127](https://github.com/nullsink/nullsink/issues/127)) ([5444997](https://github.com/nullsink/nullsink/commit/54449971e975774c496aec3b583bb8b286dcad1e))


### Bug Fixes

* **privacy:** scrub delivered credit linkage ([#124](https://github.com/nullsink/nullsink/issues/124)) ([0e5eb0f](https://github.com/nullsink/nullsink/commit/0e5eb0f21d7b27c1de040094b5c10f3be57f3753))

## [1.9.1](https://github.com/nullsink/nullsink/compare/v1.9.0...v1.9.1) (2026-07-17)


### Maintenance

* **deploy:** pin tinfoil-proxy v0.1.7 ([#121](https://github.com/nullsink/nullsink/issues/121)) ([1efd787](https://github.com/nullsink/nullsink/commit/1efd7870c0a6beb315cb0ca11d201b0000585c08))

## [1.9.0](https://github.com/nullsink/nullsink/compare/v1.8.2...v1.9.0) (2026-07-16)


### Features

* **deploy:** add guarded component upgrades ([#120](https://github.com/nullsink/nullsink/issues/120)) ([2c99826](https://github.com/nullsink/nullsink/commit/2c998262f2165ba948588ee9e691c862257c5c01))


### Bug Fixes

* **client:** collapse same-turn quote submits ([#113](https://github.com/nullsink/nullsink/issues/113)) ([857e161](https://github.com/nullsink/nullsink/commit/857e16189bfd2452a2bd90783e09530a6d60b1be))
* **client:** distinguish payment check failures ([#102](https://github.com/nullsink/nullsink/issues/102)) ([a870ff0](https://github.com/nullsink/nullsink/commit/a870ff0146f8982fe2502b2077483ec88373de5c))
* **client:** keep expired orders trackable ([#114](https://github.com/nullsink/nullsink/issues/114)) ([e991d69](https://github.com/nullsink/nullsink/commit/e991d69f728f17044ec281747336efc9e10a4a48))
* **client:** require authoritative payment verification ([#116](https://github.com/nullsink/nullsink/issues/116)) ([b55e1a7](https://github.com/nullsink/nullsink/commit/b55e1a7d4bebfc8bc1f525b93e60c1105b0611cb))
* **client:** state the single-use constraint on the pay screen ([#98](https://github.com/nullsink/nullsink/issues/98)) ([0a7aa14](https://github.com/nullsink/nullsink/commit/0a7aa148566df584163fece2e46d39364418f418))
* **deploy:** do not cache balance responses ([#105](https://github.com/nullsink/nullsink/issues/105)) ([1c59356](https://github.com/nullsink/nullsink/commit/1c59356b4138510cc99ed0cf0c6282328c962e95))
* **deploy:** preserve API errors during edge outages ([#104](https://github.com/nullsink/nullsink/issues/104)) ([922f63b](https://github.com/nullsink/nullsink/commit/922f63b5f50974095a36de854627c7398d932fa4))
* **deploy:** preserve edge error contracts ([#107](https://github.com/nullsink/nullsink/issues/107)) ([36712b1](https://github.com/nullsink/nullsink/commit/36712b12aff57f51197900adbf74a23d8823ddde))
* **deploy:** relocate Monero shared ringdb ([#119](https://github.com/nullsink/nullsink/issues/119)) ([9f8b5c1](https://github.com/nullsink/nullsink/commit/9f8b5c1ac37eb26e1522b601ef67d0eb9ce15b65))
* **errors:** clarify read failures ([#97](https://github.com/nullsink/nullsink/issues/97)) ([e361301](https://github.com/nullsink/nullsink/commit/e3613016b1fd72312ce5b710bfe8833683116945))
* **metrics:** expose aggregate payment delivery health ([#117](https://github.com/nullsink/nullsink/issues/117)) ([c1beb7f](https://github.com/nullsink/nullsink/commit/c1beb7f81230c63065fadd424c09f98adf6fd451))
* **release:** distinguish prereleases and maintenance changes ([#106](https://github.com/nullsink/nullsink/issues/106)) ([1ce9257](https://github.com/nullsink/nullsink/commit/1ce92576566ef402d27557f7546464b9a02be9e5))


### Maintenance

* **deploy:** bump pinned dependencies ([#103](https://github.com/nullsink/nullsink/issues/103)) ([0306f12](https://github.com/nullsink/nullsink/commit/0306f1237c2e198fc0f9be0ccfdae5777f375064))
* sanity-sweep cleanup — dead code, lying comments, stale references ([#99](https://github.com/nullsink/nullsink/issues/99)) ([b73c8a2](https://github.com/nullsink/nullsink/commit/b73c8a22fb381c3aa52d3ea6cdc585861159c660))

## [1.8.2](https://github.com/nullsink/nullsink/compare/v1.8.1...v1.8.2) (2026-07-11)


### Bug Fixes

* **deploy:** status-check fails loud when PAY_RAILS is unset; deploy.sh survives a box without nsk ([311e428](https://github.com/nullsink/nullsink/commit/311e428811c85f2ae967b26675192d6f748c436c))
* **order-status:** scope a status lookup to the order the client is tracking ([#78](https://github.com/nullsink/nullsink/issues/78)) ([ed17254](https://github.com/nullsink/nullsink/commit/ed172547a253881b2e0e41e3fd53a6093ab4aa5b))
* **payments:** say the proxy is unreachable instead of relaying Bun's typo hint ([311e428](https://github.com/nullsink/nullsink/commit/311e428811c85f2ae967b26675192d6f748c436c))

## [1.8.1](https://github.com/nullsink/nullsink/compare/v1.8.0...v1.8.1) (2026-07-10)


### Bug Fixes

* **client:** order fable first among Anthropic models, tier gpt-5.6 sol/terra/luna ([#89](https://github.com/nullsink/nullsink/issues/89)) ([6e8209f](https://github.com/nullsink/nullsink/commit/6e8209f1cfad445d011ec6de5a0465d10f9ad19f))
* **pricing:** bill gpt-5.6 cache writes; complete, table-driven rate card ([#87](https://github.com/nullsink/nullsink/issues/87)) ([59bd921](https://github.com/nullsink/nullsink/commit/59bd921aa8935c8603012bd43206d07e62832003))
* **pricing:** sync prices from models.dev ([#83](https://github.com/nullsink/nullsink/issues/83)) ([3041c6d](https://github.com/nullsink/nullsink/commit/3041c6d5c31bf6396cc500a3f97881dff3c42107))


### Documentation

* **deploy:** document the split cutover bootstrap + the rollback enable trap ([#85](https://github.com/nullsink/nullsink/issues/85)) ([24c568a](https://github.com/nullsink/nullsink/commit/24c568ac85f5193ba4e22b6548f05e2d84b0d706))

## [1.8.0](https://github.com/nullsink/nullsink/compare/v1.7.1...v1.8.0) (2026-07-10)


### Features

* **app:** split into proxy + payments processes over a credit socket ([#73](https://github.com/nullsink/nullsink/issues/73)) ([545c9b7](https://github.com/nullsink/nullsink/commit/545c9b7fbbf84ec934a417dea72374b23d0f2ffc))

## [1.7.1](https://github.com/nullsink/nullsink/compare/v1.7.0...v1.7.1) (2026-07-10)


### Documentation

* Open WebUI guide with a bundled Claude pipe function ([#80](https://github.com/nullsink/nullsink/issues/80)) ([d6b41eb](https://github.com/nullsink/nullsink/commit/d6b41eb0abe88ff1f61d7ba35f601b9f77301bb3))
* remove the LibreChat section from the README ([#82](https://github.com/nullsink/nullsink/issues/82)) ([517d561](https://github.com/nullsink/nullsink/commit/517d561f01e6ea4067c384a74021a3b94fcbb8de))

## [1.7.0](https://github.com/nullsink/nullsink/compare/v1.6.1...v1.7.0) (2026-07-09)


### Features

* **cli:** add `nsk migrate-revenue` so the cutover can run on a box ([#75](https://github.com/nullsink/nullsink/issues/75)) ([77d34bc](https://github.com/nullsink/nullsink/commit/77d34bc8f523130d3a204f5fd5978168359bd88c))


### Bug Fixes

* **deploy:** keep backup/restore from destroying paid-but-undelivered credits ([#76](https://github.com/nullsink/nullsink/issues/76)) ([bfda391](https://github.com/nullsink/nullsink/commit/bfda39100d67c883c9be147a8c14ffadb91a0b44))
* **deploy:** make the install + verify scripts fail loud, not silent ([#79](https://github.com/nullsink/nullsink/issues/79)) ([ed8ce9d](https://github.com/nullsink/nullsink/commit/ed8ce9d36232386a917acf4b6002a02e91713f28))
* **edge:** route GET /v1/models through Caddy (public 404 regression) ([#72](https://github.com/nullsink/nullsink/issues/72)) ([342fdec](https://github.com/nullsink/nullsink/commit/342fdeca264627b2cc0441f7f428d60f920d4002))
* persist payment sightings so a restart cannot reap or hide a paid order ([#74](https://github.com/nullsink/nullsink/issues/74)) ([616b8a8](https://github.com/nullsink/nullsink/commit/616b8a8ae6b5ea9d26b3fb219896287b043436df))


### Refactoring

* **ledger:** inject DB stores at the composition root (drop import-time singletons) ([#67](https://github.com/nullsink/nullsink/issues/67)) ([8d5fe9e](https://github.com/nullsink/nullsink/commit/8d5fe9e3470e0857143b9848f0df80ae6ff88d59))
* **ledger:** route settle through a durable in-process credit outbox ([#71](https://github.com/nullsink/nullsink/issues/71)) ([7aa29ef](https://github.com/nullsink/nullsink/commit/7aa29ef31a9a28986d4f7be629d49543e0cf2040))


### Documentation

* **deploy:** rewrite the cutover runbook from the staging run ([#77](https://github.com/nullsink/nullsink/issues/77)) ([a2b086a](https://github.com/nullsink/nullsink/commit/a2b086a6b2a7dedc94336bc3f5cd0861bf4ee293))

## [1.6.1](https://github.com/nullsink/nullsink/compare/v1.6.0...v1.6.1) (2026-07-05)


### Bug Fixes

* **client:** rename /api coins class off the shared .coins (pay-picker regression) ([#61](https://github.com/nullsink/nullsink/issues/61)) ([8dcc6fa](https://github.com/nullsink/nullsink/commit/8dcc6fa922fb3ef6b03496fbf47ba4e5378fa59b))

## [1.6.0](https://github.com/nullsink/nullsink/compare/v1.5.0...v1.6.0) (2026-07-05)


### Features

* **client:** rebuild /api as a side-by-side two-format reference ([#57](https://github.com/nullsink/nullsink/issues/57)) ([e60286c](https://github.com/nullsink/nullsink/commit/e60286ce9c3e74c3e6d21f383973d33927585f68))


### Bug Fixes

* **metrics:** flush the final window after the shutdown drain ([#59](https://github.com/nullsink/nullsink/issues/59)) ([a686d71](https://github.com/nullsink/nullsink/commit/a686d71ce3ca986a1832861b58b83608adabbdff))

## [1.5.0](https://github.com/nullsink/nullsink/compare/v1.4.1...v1.5.0) (2026-07-04)


### Features

* GET /v1/models + OpenAI-compatible client setup docs ([#49](https://github.com/nullsink/nullsink/issues/49)) ([65c9776](https://github.com/nullsink/nullsink/commit/65c977622831db02ddeb0f6b00e6eb442612a198))

## [1.4.1](https://github.com/nullsink/nullsink/compare/v1.4.0...v1.4.1) (2026-07-03)


### Bug Fixes

* **deploy:** v1.4.0 release-audit fixups ([#54](https://github.com/nullsink/nullsink/issues/54)) ([9b9bf2a](https://github.com/nullsink/nullsink/commit/9b9bf2a22f77f75ca5bab6048d31013f33433f45))

## [1.4.0](https://github.com/nullsink/nullsink/compare/v1.3.4...v1.4.0) (2026-07-03)


### Features

* **deploy:** app-box cutover for the bitcoind node-box split ([#50](https://github.com/nullsink/nullsink/issues/50)) ([a781c3a](https://github.com/nullsink/nullsink/commit/a781c3ac15ef3c8fa61edcf254d7ac3a78859931))
* **deploy:** fold the pre-cutover audit gate into the runbook + setup.sh ([#53](https://github.com/nullsink/nullsink/issues/53)) ([8fed78a](https://github.com/nullsink/nullsink/commit/8fed78a3c989c0106c0b246f237af9ea9b8ffce1))
* **deploy:** node-box bootstrap for bitcoind isolation (WireGuard) ([#45](https://github.com/nullsink/nullsink/issues/45)) ([fefdf33](https://github.com/nullsink/nullsink/commit/fefdf33e5deed763ea4f17043401ea4ed42a55a2))


### Bug Fixes

* **deploy:** allow signet RPC (38332) over wg0 on the node box ([#51](https://github.com/nullsink/nullsink/issues/51)) ([be67714](https://github.com/nullsink/nullsink/commit/be677149d233ede1ea7034fa5c819c39c220c321))


### Documentation

* **deploy:** node-box DX — [Peer] block print, ufw + [signet] gotchas ([#52](https://github.com/nullsink/nullsink/issues/52)) ([46397aa](https://github.com/nullsink/nullsink/commit/46397aa02e61b86fff5baa7d7f3be1d2ead5ad9b))

## [1.3.4](https://github.com/nullsink/nullsink/compare/v1.3.3...v1.3.4) (2026-07-02)


### Bug Fixes

* **client:** drop the claude-fable-5 "down" flag on the models page ([#46](https://github.com/nullsink/nullsink/issues/46)) ([e3c5d1b](https://github.com/nullsink/nullsink/commit/e3c5d1b90f5d0fa34709860bbf812dd71590ddd1))

## [1.3.3](https://github.com/nullsink/nullsink/compare/v1.3.2...v1.3.3) (2026-07-01)


### Features

* **pricing:** add claude-sonnet-5 (sync from models.dev) ([#41](https://github.com/nullsink/nullsink/issues/41)) ([ff15d3d](https://github.com/nullsink/nullsink/commit/ff15d3dab7869dfd3b41798c9fb1048649effa2c))


### Chores

* pin release to 1.3.3; price syncs cut patch releases ([#44](https://github.com/nullsink/nullsink/issues/44)) ([06cbe41](https://github.com/nullsink/nullsink/commit/06cbe417715a8a58b7e151ebcf8bb80a081d526f))

## [1.3.2](https://github.com/nullsink/nullsink/compare/v1.3.1...v1.3.2) (2026-06-30)


### Bug Fixes

* **client:** bump stale OpenAI quickstart example to gpt-5.5 ([#39](https://github.com/nullsink/nullsink/issues/39)) ([fd1137d](https://github.com/nullsink/nullsink/commit/fd1137dbbc0d606bc8f8043ff7dad46ecb8544f5))
* **deploy:** remove the monero-wallet-rpc watchdog + node failover ([#37](https://github.com/nullsink/nullsink/issues/37)) ([bdf76f9](https://github.com/nullsink/nullsink/commit/bdf76f90ae79bb4e1f331c55634a3d1c5876a841))

## [1.3.1](https://github.com/nullsink/nullsink/compare/v1.3.0...v1.3.1) (2026-06-30)


### Bug Fixes

* **client:** wordmark stagger survives prod CSP (move delays to CSS) ([#35](https://github.com/nullsink/nullsink/issues/35)) ([58259a8](https://github.com/nullsink/nullsink/commit/58259a8b1a24c7ba3c419326d84d1592508cab1f))

## [1.3.0](https://github.com/nullsink/nullsink/compare/v1.2.0...v1.3.0) (2026-06-30)


### Features

* **client:** /start Tinfoil on-ramp + lighter /models diagram wording ([#22](https://github.com/nullsink/nullsink/issues/22)) ([a95f9e7](https://github.com/nullsink/nullsink/commit/a95f9e7d3112e4b9309f87d0411813d9f20ac642))
* **client:** drop /about page; models copy (Frontier tier, identity line) ([#23](https://github.com/nullsink/nullsink/issues/23)) ([09fcba2](https://github.com/nullsink/nullsink/commit/09fcba27f03afd5b559549515fb4bf64bf6921a2))
* **client:** redesign /models — open-weight vs closed trust tiers ([#20](https://github.com/nullsink/nullsink/issues/20)) ([2140969](https://github.com/nullsink/nullsink/commit/2140969d13add2d24c37736d6bc4f65db6a25418))
* **client:** redesign the landing — two-column home, single key field, models tiers ([#24](https://github.com/nullsink/nullsink/issues/24)) ([2b444ff](https://github.com/nullsink/nullsink/commit/2b444ffcde4f5825d62e3e761ce714525a9d67e0))
* **client:** show the deployed version beside the wordmark ([#18](https://github.com/nullsink/nullsink/issues/18)) ([2452244](https://github.com/nullsink/nullsink/commit/24522442afc20c0fdc9e93b026bac8228f66fa22))
* **client:** UI follow-ups — provider links, /api copy + dual error envelopes, active nav, /rails flicker fix ([#27](https://github.com/nullsink/nullsink/issues/27)) ([e12d611](https://github.com/nullsink/nullsink/commit/e12d611661d88217fded4539a927ba76898e2130))
* **client:** UI polish — persistent hint, remove fades, /api + nav tweaks, drop SEO pages ([#28](https://github.com/nullsink/nullsink/issues/28)) ([6b51e0f](https://github.com/nullsink/nullsink/commit/6b51e0f44e40e7ab44fe387a2398509cf9f65c71))
* **client:** wordmark seed → 999 ([#29](https://github.com/nullsink/nullsink/issues/29)) ([2520c8c](https://github.com/nullsink/nullsink/commit/2520c8c4fdc61e329f781997d8ff25f45bdd16b1))
* **deploy:** MONERO_NODE failover — comma-separated node list + launch wrapper ([#33](https://github.com/nullsink/nullsink/issues/33)) ([bba9bd2](https://github.com/nullsink/nullsink/commit/bba9bd2acdd26872a2638f16a43428b800549906))
* **deploy:** watchdog to restart a hung monero-wallet-rpc ([#30](https://github.com/nullsink/nullsink/issues/30)) ([c6c1fcc](https://github.com/nullsink/nullsink/commit/c6c1fccb7ef762bc5d581071d0bde84e43b3d25f))
* **providers:** Tinfoil provider — namespaced routing + enclave attestation ([#13](https://github.com/nullsink/nullsink/issues/13)) ([96b9946](https://github.com/nullsink/nullsink/commit/96b994620af0b5a51d3b830e143fb0352624a2c2))


### Bug Fixes

* **client:** accessibility + i18n audit fixes ([#31](https://github.com/nullsink/nullsink/issues/31)) ([998005f](https://github.com/nullsink/nullsink/commit/998005fd8b2e50152408f467adb8f52340bee229))
* **deploy:** reconcile timers on redeploy + warn on changed rail-daemon units ([#34](https://github.com/nullsink/nullsink/issues/34)) ([f31ea5a](https://github.com/nullsink/nullsink/commit/f31ea5ada4138a4f96bd54dda0aba5effde45005))


### Refactoring

* **deploy:** trim wallet-rpc watchdog + bound the heal ([#32](https://github.com/nullsink/nullsink/issues/32)) ([b453028](https://github.com/nullsink/nullsink/commit/b4530283b73670696c239c26d7715c7a8e208c69))

## [1.2.0](https://github.com/nullsink/nullsink/compare/v1.1.0...v1.2.0) (2026-06-26)


### Features

* **cli:** add `nsk orders` — operator view of in-flight payment orders ([#14](https://github.com/nullsink/nullsink/issues/14)) ([655ef00](https://github.com/nullsink/nullsink/commit/655ef00173b5726e5b4903710d269ab6c2c7cb1f))

## [1.1.0](https://github.com/nullsink/nullsink/compare/v1.0.2...v1.1.0) (2026-06-25)


### Features

* **providers:** make Anthropic optional, require ≥1 provider (S17) ([#11](https://github.com/nullsink/nullsink/issues/11)) ([17d1478](https://github.com/nullsink/nullsink/commit/17d14784ef36aaeac16c3679c38d8a20e49dd6fb))

## [1.0.2](https://github.com/nullsink/nullsink/compare/v1.0.1...v1.0.2) (2026-06-24)


### Bug Fixes

* **client:** point the GitHub links (footer + About) at the repo ([#9](https://github.com/nullsink/nullsink/issues/9)) ([4ca75f3](https://github.com/nullsink/nullsink/commit/4ca75f380220986a063600a00af04583555399b9))
* **cost:** sanitize usage counts so a malformed upstream can't bill NaN/negative ([#6](https://github.com/nullsink/nullsink/issues/6)) ([582c039](https://github.com/nullsink/nullsink/commit/582c039900d31a0b4f0ed104158d15e07f57ae76))

## [1.0.1](https://github.com/nullsink/nullsink/compare/v1.0.0...v1.0.1) (2026-06-23)


### Bug Fixes

* **release:** grant release-please's build job the attestation permissions ([#2](https://github.com/nullsink/nullsink/issues/2)) ([632dbce](https://github.com/nullsink/nullsink/commit/632dbcee3dd33f96be960c9221f630412e175f57))

## [0.12.0](https://github.com/nullsink/nullsink/compare/v0.11.0...v0.12.0) (2026-06-23)


### Features

* **release:** automate changelog + releases with release-please ([#53](https://github.com/nullsink/nullsink/issues/53)) ([8a2f7ac](https://github.com/nullsink/nullsink/commit/8a2f7ac89acc256d65eb8bfa5ec32ebc3231b413))
