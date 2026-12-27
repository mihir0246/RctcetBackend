# Graph Report - RctcetBackend  (2026-12-27)

## Corpus Check
- 28 files · ~38,720 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 129 nodes · 159 edges · 13 communities detected
- Extraction: 89% EXTRACTED · 11% INFERRED · 0% AMBIGUOUS · INFERRED: 17 edges (avg confidence: 0.8)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- [[_COMMUNITY_Community 0|Community 0]]
- [[_COMMUNITY_Community 1|Community 1]]
- [[_COMMUNITY_Community 2|Community 2]]
- [[_COMMUNITY_Community 3|Community 3]]
- [[_COMMUNITY_Community 4|Community 4]]
- [[_COMMUNITY_Community 5|Community 5]]
- [[_COMMUNITY_Community 7|Community 7]]
- [[_COMMUNITY_Community 8|Community 8]]
- [[_COMMUNITY_Community 9|Community 9]]
- [[_COMMUNITY_Community 10|Community 10]]
- [[_COMMUNITY_Community 12|Community 12]]
- [[_COMMUNITY_Community 13|Community 13]]
- [[_COMMUNITY_Community 14|Community 14]]

## God Nodes (most connected - your core abstractions)
1. `createApp()` - 13 edges
2. `createTransporter()` - 6 edges
3. `dispatchEmail()` - 6 edges
4. `postToAppsScript()` - 5 edges
5. `buildFixture()` - 5 edges
6. `buildFixtureApp()` - 5 edges
7. `buildFixture()` - 5 edges
8. `buildFixture()` - 5 edges
9. `buildPhase4Fixture()` - 5 edges
10. `sendMemberOtpEmail()` - 4 edges

## Surprising Connections (you probably didn't know these)
- `createApp()` --calls--> `createRegistrationService()`  [INFERRED]
  server.js → SRC\Registrations.js
- `createApp()` --calls--> `createAuthMiddleware()`  [INFERRED]
  server.js → SRC\authMiddleware.js
- `createApp()` --calls--> `createMemberIdentityService()`  [INFERRED]
  server.js → SRC\memberIdentity.js
- `createApp()` --calls--> `createSaaFineService()`  [INFERRED]
  server.js → SRC\SaaFine.js
- `createApp()` --calls--> `createEventsService()`  [INFERRED]
  server.js → SRC\Events.js

## Communities

### Community 0 - "Community 0"
Cohesion: 0.23
Nodes (10): buildSignedAppsScriptPayload(), canonicalJsonStringify(), postToAppsScript(), requireServerEnv(), verifySignedAppsScriptEnvelope(), buildOutboxId(), dispatchAppsScriptSync(), retryFailedSync() (+2 more)

### Community 1 - "Community 1"
Cohesion: 0.18
Nodes (8): createEventsService(), buildFixture(), createIsolatedCache(), createMockAuth(), createTransactionalDb(), createRolesService(), createSaaFineService(), createApp()

### Community 2 - "Community 2"
Cohesion: 0.21
Nodes (6): createAuthMiddleware(), expandUserPermissions(), hasPermission(), isActiveMember(), resolveUserPermissions(), sanitizeUserProfile()

### Community 3 - "Community 3"
Cohesion: 0.22
Nodes (1): createMemberIdentityService()

### Community 4 - "Community 4"
Cohesion: 0.31
Nodes (4): getAllowedCloudinaryClouds(), parseWithZod(), validateEventRegistrationBody(), validateUploadedFileUrl()

### Community 5 - "Community 5"
Cohesion: 0.64
Nodes (7): createTransporter(), dispatchEmail(), escapeHtml(), sendFineIssuedEmail(), sendFineReceiptEmail(), sendMemberAlreadyActiveNoticeEmail(), sendMemberOtpEmail()

### Community 7 - "Community 7"
Cohesion: 0.53
Nodes (4): buildFixtureApp(), createIsolatedCache(), createMockAuth(), createMockDb()

### Community 8 - "Community 8"
Cohesion: 0.53
Nodes (4): buildFixture(), createIsolatedCache(), createMockAuth(), createStatefulDb()

### Community 9 - "Community 9"
Cohesion: 0.53
Nodes (4): buildFixture(), createIsolatedCache(), createMockAuth(), createTransactionalMockDb()

### Community 10 - "Community 10"
Cohesion: 0.53
Nodes (4): buildPhase4Fixture(), createIsolatedCache(), createMockAuth(), createTransactionalMockDb()

### Community 12 - "Community 12"
Cohesion: 0.5
Nodes (3): calculateAuthoritativeEventPricing(), createRegistrationService(), parseEventPrice()

### Community 13 - "Community 13"
Cohesion: 0.5
Nodes (2): authenticateSheets(), readEventsDrive()

### Community 14 - "Community 14"
Cohesion: 0.83
Nodes (3): getAllowedOrigins(), isValidHttpUrl(), validateStartupEnv()

## Knowledge Gaps
- **Thin community `Community 3`** (9 nodes): `computeOtpHmac()`, `createMemberIdentityService()`, `getOtpHmacSecret()`, `hashEmailKey()`, `isEligibleActiveRosterMember()`, `normalizeMemberDoc()`, `parseHoursValue()`, `stableMemberIdForEmail()`, `memberIdentity.js`
  Too small to be a meaningful cluster - may be noise or needs more connections extracted.
- **Thin community `Community 13`** (4 nodes): `authenticateSheets()`, `readEventsDrive()`, `auth.js`, `EventsDrive.js`
  Too small to be a meaningful cluster - may be noise or needs more connections extracted.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `createApp()` connect `Community 1` to `Community 2`, `Community 3`, `Community 7`, `Community 8`, `Community 9`, `Community 10`, `Community 12`, `Community 14`?**
  _High betweenness centrality (0.249) - this node is a cross-community bridge._
- **Why does `createMemberIdentityService()` connect `Community 3` to `Community 1`?**
  _High betweenness centrality (0.058) - this node is a cross-community bridge._
- **Are the 12 inferred relationships involving `createApp()` (e.g. with `createRegistrationService()` and `createSaaFineService()`) actually correct?**
  _`createApp()` has 12 INFERRED edges - model-reasoned connections that need verification._
- **Are the 2 inferred relationships involving `postToAppsScript()` (e.g. with `dispatchAppsScriptSync()` and `retryFailedSync()`) actually correct?**
  _`postToAppsScript()` has 2 INFERRED edges - model-reasoned connections that need verification._