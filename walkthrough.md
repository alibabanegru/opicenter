# Security Summary

**Reviewed Files**: 14
**Issues Resolved**: 10

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Open Booking Email Relay | `api/index.ts` | 580 | Any verified patient Google account could pass an arbitrary `patientEmail` to `/api/notify-booking` and trigger clinic SMTP emails to third-party recipients. | Medium | Fixed | Restricted non-staff callers so `/api/notify-booking` only sends confirmation emails to the caller's own verified Google account email. |
| Spoofable Origin & Preview Host Bypass | `api/index.ts` | 206, 626 | `requireClinicOriginAndHeader` and `/api/verify-recaptcha` trusted client-supplied `X-Forwarded-Host: localhost` headers, allowing simulated reCAPTCHA tokens or cross-origin requests to bypass verification. | High | Fixed | Removed trust in `localhost`/`127.0.0.1` forwarded hosts and evaluated preview host status strictly from server `APP_URL` or the actual `Host` header. |
| Rate Limit IP Header Spoofing | `api/index.ts` | 11, 177 | `createRateLimiter` read the raw leftmost `X-Forwarded-For` header without configuring Express proxy trust, letting callers rotate spoofed headers to evade rate limits. | Medium | Fixed | Enabled `app.set("trust proxy", 1)` and keyed rate-limit buckets by `req.ip`. |
| Slot Lock Hijacking & Weak Rules | `firestore.rules` | 29, 75, 152, 317 | Non-staff `update` rules on `/slot_locks/{lockId}` only validated the incoming `lockedByUid` without verifying ownership of the existing lock, while `isValidDocId` and `isValidClinicSettings` lacked path-segment and logo-size bounds. | High | Fixed | Enforced existing lock ownership (`resource.data.lockedByUid == request.auth.uid`) or 5-minute expiration via `lockedAtMs`, added `/` and `..` rejection to `isValidDocId`, and capped logo string sizes. |
| Unbound Slot Availability & Appointment Fields | `firestore.rules` | 189, 209, 240 | Any signed-in user (even unverified) could read `slot_availability` or `configs`, create orphaned `slot_availability` documents without an appointment, or attach internal fields on online appointment creation. | High | Fixed | Required `isVerifiedSignedIn()`, atomically linked non-staff `slot_availability` writes to `/appointments/{slotId}` via `existsAfter`/`getAfter`, and blocked internal staff-only fields on patient appointment creation. |
| CSV Formula Injection | `src/lib/stringUtils.ts` | 144 | `escapeCsvField` quoted CSV cells without neutralizing leading formula characters (`=`, `+`, `-`, `@`, tab, CR), allowing spreadsheet formula execution on export. | Medium | Fixed | Prefixed formula-triggering strings with a single quote while preserving valid signed diopter numbers (such as `-1.25` or `+2.50`). |
| Persistent Admin Session in Local Storage | `src/App.tsx` | 1406 | Doctor sessions were kept in `sessionStorage`, but Administrator sessions were still saved to persistent `localStorage`, remaining accessible across browser restarts. | Medium | Fixed | Extended session-only storage enforcement (`isPrivilegedSessionOnlyRole`) to both doctor and admin profiles and purged any legacy local admin cache on load. |
| Deleted Patient PII in Local Storage | `src/App.tsx` | 4736, 5785, 18815 | Undo/recovery backups containing deleted patient names, phones, CNP values, and appointments were persisted indefinitely in `localStorage`. | Medium | Fixed | Migrated `deletedOrdersBackup`, `deletedPatientsBackup`, `deletedAppointmentsBackup`, and `deleted_appointments_history_v1` to `sessionStorage` and cleared any legacy `localStorage` copies. |
| Same-Origin & Client Email Alignment | `src/components/PatientPortal.tsx` | 465, 479 | Online slot locks omitted numeric `lockedAtMs` timestamps needed for server-side expiry validation, and booking emails passed raw form values instead of the signed-in Google email. | Low | Fixed | Added `lockedAtMs: Date.now()` to transaction slot-lock writes and aligned notification payloads with `auth.currentUser?.email`. |
| Upstream Package Advisories | `package.json` | 21 | `bun audit` flagged advisories in lockfile dependencies (mostly transitive packages under `firebase`, `vite`, `tailwindcss`, and `express`/`nodemailer`). | Low | Needs Follow-Up | Core runtime endpoints are protected by server validation and auth middleware; schedule coordinated minor/major package upgrades and regression testing when updating `vite`/`express`/`nodemailer`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Firebase Token Verification | `api/index.ts` | Protected endpoints verify RS256 Google Firebase ID tokens against Google's public X.509 certificates, issuer, audience, and `email_verified` claims. |
| Clinic Staff Authorization | `api/index.ts`, `firestore.rules` | Sensitive API routes (`/api/notify-login`, `/api/send-sms`, `/api/sms-status`) and clinical Firestore collections (`medicalRecords`, `medicalDocuments`, `glasses_orders`, `users`) allow access strictly for the verified clinic staff account. |
| Outbound SMS SSRF Guard | `api/index.ts` | `resolveAllowedSmsGateHost` strips credentials/paths and restricts SMS gateway forwarding exclusively to `api.sms-gate.app` and its subdomains over HTTPS. |
| Safe Email HTML Rendering | `api/index.ts` | Dynamic patient and user inputs in notification emails pass through `escapeHtml` and `sanitizeHeaderValue` to prevent HTML or mail-header injection. |
| Safe DOM & Signature Rendering | `src/components/GDPRModal.tsx`, `src/utils/whatsappUtils.ts` | No `dangerouslySetInnerHTML`, `innerHTML`, or `eval` sinks are used in client components, external WhatsApp links open with `noopener,noreferrer`, and Wacom `BroadcastChannel` messaging operates strictly same-origin. |

---

## PoC Verification

### 1. Open Booking Email Relay on `/api/notify-booking`

#### Summary
| Field | Value |
|---|---|
| Issue Type | Broken Access Control / Open Email Relay |
| Impact | Medium |
| Affected File | `api/index.ts:580` |
| Test Scenario | `POST /api/notify-booking` authenticated as verified patient `patient@example.com` with `{"patientEmail": "victim@external.com", "patientName": "Test", "startTime": "2026-12-12T10:00:00Z"}` |

#### How It Was Fixed
Added an explicit recipient ownership check verifying that any caller other than verified clinic staff can only request booking notifications for their own authenticated Firebase email address.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `POST /api/notify-booking` passes `requireClinicOriginAndHeader` and `requireFirebaseAuth` (`api/index.ts:582-583`). | Extracts verified `callerEmail` (`patient@example.com`) |
| 2 | Route compares `requestedRecipient` (`victim@external.com`) against `callerEmail` with `!isStaffCaller` (`api/index.ts:601-603`). | Mismatch detected (`victim@external.com !== patient@example.com`) |
| 3 | Handler immediately returns HTTP `403` before invoking `sendBookingConfirmationEmail` (`api/index.ts:604-608`). | **Blocked Safely** |

#### Conclusion
**Fix Verified** - Verified patient sessions can no longer trigger booking emails to third-party email addresses.

---

### 2. Spoofed `X-Forwarded-Host: localhost` Preview Bypass on `/api/verify-recaptcha`

#### Summary
| Field | Value |
|---|---|
| Issue Type | Host Header Spoofing / Security Check Bypass |
| Impact | High |
| Affected File | `api/index.ts:626` |
| Test Scenario | `POST /api/verify-recaptcha` on a production deployment with headers `Origin: http://localhost`, `X-Forwarded-Host: localhost`, `X-Clinic-App: 1`, and body `{"token": "mock_recaptcha_enterprise_token_123"}` |

#### How It Was Fixed
Removed client-controlled `Origin` and `X-Forwarded-Host: localhost` values from host allowlisting and preview-environment detection, deriving `effectiveHost` strictly from server `APP_URL` or the server `Host` header.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request enters `requireClinicOriginAndHeader` (`api/index.ts:206`). `trustedForwardedHost` ignores `localhost` (`api/index.ts:221-227`). | Allowed hosts evaluate to the production host only |
| 2 | `allowedHosts.has("localhost")` returns `false` (`api/index.ts:241-246`). | HTTP `403` returned immediately |
| 3 | Even inside `/api/verify-recaptcha` directly, `isPreviewEnvironment` checks `appUrlHostname \|\| rawHostOnly` (`api/index.ts:642-647`), rejecting simulated tokens with HTTP `400` (`api/index.ts:673-690`). | **Blocked Safely** |

#### Conclusion
**Fix Verified** - Simulated reCAPTCHA tokens cannot be accepted in production by forging `X-Forwarded-Host` or `Origin` headers.

---

### 3. Firestore Slot Lock Hijacking & Orphaned Availability Exhaustion

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Ownership & Transactional Integrity Enforcement in Security Rules |
| Impact | High |
| Affected File | `firestore.rules:209`, `firestore.rules:317` |
| Test Scenario | Verified patient B (`uid_B`) attempts (a) `update` on `/slot_locks/doc1_slot` owned by patient A (`lockedByUid: uid_A`, `lockedAtMs: now - 10000`) with `lockedByUid: uid_B`, or (b) standalone `create` on `/slot_availability/fake_id` without a matching `/appointments/fake_id` write |

#### How It Was Fixed
Split `slot_locks` `create` and `update` rules to require matching existing `resource.data.lockedByUid` (or >5-minute server-clock expiration via `lockedAtMs`), and bound non-staff `slot_availability` writes atomically to `/appointments/{slotId}` via `existsAfter` and `getAfter`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Update on `/slot_locks/doc1_slot` enters `allow update` (`firestore.rules:326-335`). | Checks `resource.data.lockedByUid == 'uid_B'` (false) and expiry (`10000 > 300000`, false) |
| 2 | Standalone create on `/slot_availability/fake_id` enters `allow create` (`firestore.rules:211-220`). | `existsAfter(/appointments/fake_id)` evaluates to `false` |
| 3 | Firestore security engine rejects both operations before commit (`npx eslint firestore.rules` validated, deployed via `DeployRules`). | **Blocked Safely** |

#### Conclusion
**Fix Verified** - Verified patients cannot hijack active slot locks or block calendar slots without an accompanying valid booking request.

---

### 4. CSV Formula Injection in Patient/Order Exports

#### Summary
| Field | Value |
|---|---|
| Issue Type | Spreadsheet Formula Injection |
| Impact | Medium |
| Affected File | `src/lib/stringUtils.ts:144` |
| Test Scenario | Exported patient note containing `=CMD\|'/C calc'!A0` or `@SUM(1+1)*cmd\|'/C calc'!A0` passed into `escapeCsvField` |

#### How It Was Fixed
Updated `escapeCsvField` to prefix strings starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading `'` while keeping valid signed diopter readings (`/^[+-]\d+(?:[.,]\d+)?$/`) intact.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload `=CMD\|'/C calc'!A0` enters `escapeCsvField` (`src/lib/stringUtils.ts:144`). | Matches `/^[=+\-@\t\r]/` |
| 2 | Numeric diopter guard `/^[+-]\d+(?:[.,]\d+)?$/` returns `false` (`src/lib/stringUtils.ts:147`). | Prepends `'` (`'=CMD\|'/C calc'!A0`) |
| 3 | Standard double-quote escaping runs and returns `"'=CMD\|'/C calc'!A0"` (`src/lib/stringUtils.ts:150-151`). | **Neutralized Safely** |

#### Conclusion
**Fix Verified** - Exported CSV fields render as literal text in Excel/LibreOffice rather than evaluating injected spreadsheet formulas.
