# DNSC e-Clearance Hub

**IT312 Integrative Programming and Technologies**  
**Track A · Group scope · Technical submission draft**  
Davao del Norte State College · First Semester, SY 2026–2027

The group supplies the member names and roles, set, instructor, submission date, and evaluation evidence before submitting.

## Abstract

The DNSC e-Clearance Hub integrates a Registrar JSON API, Library XML exports, Accounting CSV exports, and Student Affairs staff records. An automated worker verifies file signatures, maps approved records into a common clearance schema, and records the reason for each rejection. A role-scoped REST API supplies each student’s clearance, supports office decisions, and generates masked Registrar reports. The Hub calculates deadlines using Philippine public holidays and issues expiring QR clearance slips. This build was tested with the supplied synthetic starter kit. Technical evidence is included. The field evaluation is pending.

## Chapter 1 · Introduction

Paper clearance requires students to visit multiple offices that maintain different records. The Hub gives students a consolidated status and lets office staff see requests and record a decision for their own office. The Registrar can monitor the cohort, review rejects and audit events, and download reports. IT support maintains source credentials and the daily schedule.

This scope covers one academic term and the official synthetic Track A inputs. It assumes records absent from a valid office export have not been confirmed by that office. Students on leave or excluded from the active roster are left out of current clearance and reports. Campus staff can record decisions without changing systems used by other offices.

## Chapter 2 · Solution design

<div class="architecture">
  <div><strong>Office and external sources</strong>Registrar REST / JSON<br>Library XML + signed manifest<br>Accounting CSV + signed manifest<br>Nager.Date Philippines calendar</div>
  <div><strong>Hub services</strong>Registrar client, deadline service<br>Scheduled import and reject log<br>Clearance calculation, sessions, HMAC<br>SQLite and audit log</div>
  <div><strong>Secured REST API clients</strong>Student PWA<br>Office review queues<br>Registrar reports and logs<br>QR slip verification</div>
</div>

The Registrar client retrieves every page before committing the active roster. Office files enter through the worker, which authenticates both the manifest and the file digest before parsing. The importers map records to student and office, calculate a status and reason, and preserve invalid rows as reject messages. Staff write Student Affairs records through the API. The student, staff and admin interfaces all call the same API and never open SQLite directly. Aggregates and exports derive from current state.

**Emerging technology 1 · Mobile PWA.** An installable portal lets students revisit clearance on a phone without a separate native distribution workflow. The service worker saves public offline assets. Clearance, authentication, and verification remain online so the app does not display cached decisions.

**Emerging technology 2 · QR clearance slip.** A fully cleared student gets an expiring code inside a scannable URL. The API checks the code’s HMAC, issuance record, expiry and current clearance revision. This lets an office confirm a slip while the public check returns only a masked ID.

## Chapter 3 · Implementation

- **R1–R2.** The worker processes matching drop-folder pairs, appends timestamped JSON logs and archives processed pairs. The schedule runs daily at 06:00 Philippine time and generates HOLD counts by office. If Registrar sync fails, the daily job keeps queued exports for the next successful sync and logs the upstream failure.
- **R5–R8.** The Registrar client uses the provided REST mock and handles invalid paging, timeouts, malformed JSON, 4xx and retryable server failures. Nager.Date provides nationwide Philippine holidays. The three role views use the Hub API. The preview calendar returned **December 22, 2026** for ten working days after December 7.
- **R9–R10.** Library XML and Accounting CSV map to the same clearance model. Students whose records cannot be mapped keep their prior status. Duplicate rows for a student are rejected together. The supplied authentic exports produced 23 accepted and 6 rejected Library rows, and 38 accepted and 4 rejected Accounting rows. Registrar reports support CSV, JSON and XML.
- **R11–R16.** Input contracts allow-list fields, values, formats and scope. SQLite binds parameters. Passwords are salted PBKDF2-SHA256 hashes. The API uses expiring server-side sessions and HTTPS-only cookies in the hosted setup. Imports require signed manifests and reject repeats by nonce or source digest. Staff decisions have an actor, action, reason, office and timestamp. Public verification and Registrar exports mask student IDs.

## Chapter 4 · Testing and evaluation

The automated suite passed 32 cases against isolated databases. The browser walkthrough verified all three role views, a student review resolved by staff, the resulting student status, an XML Registrar download, audit and reject logs, and QR verification on a phone viewport. The PWA showed its reconnect screen offline. The supplied altered Accounting CSV was quarantined before import.

**R18 field evaluation.** Pending. The assignment calls for 15 students from other IT312 sets, three instructors, and 12 students from other year levels and institutes. The group must gather genuine signed ratings, consented photos and a masterlist using the official forms. No ratings, attendance, consent, or participant evidence have been recorded here.

## Chapter 5 · Conclusion

The project demonstrates a consolidated clearance workflow using the provided separate office systems and synthetic data. Before institutional deployment, configure the real semester, identity provisioning, approved source contracts and storage controls. Update this chapter with observed feedback after the course evaluation.

## References

1. IT312 Final Project DNSC e-Clearance Hub, Track A requirements and rubric.
2. IT312 Final Project Briefing, role scope and evaluation procedure.
3. IT312 Track A starter kit, supplied Registrar mock and signed exports.
4. Nager.Date Public Holidays API, <https://date.nager.at/>.
5. Flask documentation, <https://flask.palletsprojects.com/>.
6. DNSC Program Offerings and Facilities, <https://dnsc.edu.ph/program-offerings/> and <https://dnsc.edu.ph/facilities/>.

## Appendices A–D · Evaluation evidence

| Appendix | Material to insert after the field evaluation |
| --- | --- |
| A · Ratings summary | Official summaries by rater group and overall, weighted mean and verbal interpretation |
| B · Rating sheets | 30 signed official sheets in masterlist order |
| C · Photo documentation | 30 consented captioned photos |
| D · Masterlist | Rater group, date, sheet number, photo number and signature |

## Appendix E · REST API specification

All paths below are relative to `/api`. JSON requests use `Content-Type: application/json`. Protected routes rely on the HttpOnly session cookie from login. Errors have a JSON `{"error":"message"}` body. Protected routes can return 401 or 403. Unknown query parameters and malformed payloads return 400. The file-report response is the selected format.

| Method and path | Role | Example input | Success example and key errors |
| --- | --- | --- | --- |
| GET /programs | Public | None | 200 published DNSC program catalog grouped by institute and level |
| GET /config | Public | None | 200 `{"demo":true,"term":"1st Semester, AY 2026–2027"}` |
| POST /login | Public | `{"email":"student@example.test","password":"…"}` | 200 `{"user":{"role":"student",…}}` plus cookie, 401 invalid login, 429 rate limit |
| POST /demo | Demo only | `{"account":"student"}` | 200 same session result, 404 disabled, 429 rate limit |
| GET /session | Public | Cookie if available | 200 `{"user":null}` or role and account details |
| DELETE /session | Public | Cookie if available | 204 revokes session and removes cookie |
| GET /deadline | Any role | None | 200 `{"date":"2026-12-22","source":"Nager.Date",…}`, 503 when source and cache are unavailable |
| GET /me/clearance | Student | None | 200 student profile, activity, `"overall":"HOLD"` and office status objects |
| POST /me/requests | Student | `{"office":"student-affairs","note":"Equipment returned"}` | 201 `{"id":1,"office":"student-affairs","status":"PENDING"}`, 409 already cleared or in review |
| GET /staff/queue | Staff | None | 200 `{"office":"student-affairs","students":[…]}` for that office |
| PUT /staff/students/{id}/decision | Staff | `{"status":"HOLD","reason":"Equipment due"}` | 200 student ID, office, status, reason. 404 unknown active ID, 409 outstanding equipment |
| PUT /staff/students/{id}/affairs | Affairs staff | `{"memberships":"Eco Club","unreturned":0}` | 200 `{"status":"CLEARED",…}`, 404 unknown active ID |
| GET /admin/overview | Admin | None | 200 `{"total":39,"cleared":1,"offices":[…],"imports":[…]}` |
| GET /admin/rejects | Admin | None | 200 `{"records":[{"filename":"…","row_number":42,"reason":"…","occurred":"…"}]}` |
| GET /admin/audit | Admin | None | 200 `{"records":[{"actor":"…","action":"HOLD","office":"…","student_id":"••••-928",…}]}` |
| POST /admin/sync | Admin | `{}` | 200 `{"roster":40,"files":[]}`, 502 upstream failure |
| GET /reports?format=csv | Admin | csv, json or xml | 200 attachment with masked ID, office statuses and overall status |
| POST /me/slips | Student | `{}` | 201 `{"token":"…","qr":"data:image/png;base64,…","expires":…, "student_id":"••••-691"}`, 409 not cleared |
| POST /slips/verify | Public | `{"token":"…"}` | 200 `{"valid":true,"student_id":"••••-691","issued":…,"expires":…}`, 404 invalid, 410 expired or changed |

## Appendix F · Data mapping specification

Common model: `students(id,name,program,year,email,active)`, `office_status(student_id,office,status,reason,source,updated)`, and audit events. Student ID is the join key. Invalid rows are logged with source filename, row/element position, timestamp and reasons.

| Source fields | Target or use | Rule | Reject condition |
| --- | --- | --- | --- |
| Registrar JSON: student_id | students.id | Normalize to four digits, hyphen, five digits | Malformed or duplicate ID aborts roster transaction |
| first_name, last_name, middle_initial, email | students.name and email | Compose name; validate email | Invalid name, initial or duplicate email |
| program_code, program_name, year_level, status | program, year, active | Check allowed codes and matching names. ENROLLED active, LOA/INACTIVE excluded | Invalid code, year, status, or page metadata |
| Library XML: borrower.studentNo | office_status.student_id | Match against active Registrar roster | Unknown, malformed or duplicate ID |
| name, program, yearLevel, email, lastBorrowed | Input validation | Name in LAST, First M. format. Map BSIT, BSIS, BSA, BSED-MATH, BSCRIM. Check year/email and MM/DD/YYYY | Bad name, program disagreement, invalid date or year/email |
| unreturnedBooks, unpaidFines | office_status.status, reason | Nonnegative whole books and exact decimal fine. A positive count or fine produces HOLD | Invalid count or fine, negative value |
| Accounting CSV: StudentNo | office_status.student_id | Match against active roster | Unknown, malformed or duplicate ID |
| Name, Term, LastPaymentDate | Input validation | Check name and term. Allow an empty date, otherwise require YYYY-MM-DD | Bad name or term, impossible date |
| Assessed, Paid, Balance | office_status.status, reason | Allow correct comma grouping. Verify assessed minus paid equals balance. Positive balance produces HOLD | Missing, malformed, negative or mismatched amount |
| Staff affairs: memberships, unreturned | affairs, office_status | Store allowed details. Positive unreturned count produces HOLD | Wrong role or office, invalid fields/count, unknown active student |
| Signed manifest: file, source, record_count, created_at, sha256, nonce, signature | imports, rejects | Check source/filename/date, HMAC, digest, count and freshness before committing | Invalid signature/digest, replay, older snapshot, wrong count or schema |

## Appendix G · Test report

The executed cases and assertions are in `tests/test_group.py`. **Actual result:** all 32 cases passed. The fixture kit deliberately contains invalid rows. The same tests verified they were isolated from accepted rows.

| Cases | Input exercised | Expected and observed |
| --- | --- | --- |
| 01–04 | Roster pages, LOA, 503/401 and malformed JSON | 40 records, one inactive. Retry 503, refuse invalid data and preserve roster. Pass. |
| 05–07 | Holiday plus weekend, unavailable API, stale cache | December 22 with correct calendar. Fail without cache or identify cached fallback. Pass. |
| 08–12 | Authentic, altered, replayed, invalidly signed and unsafe XML files | Archive authentic pairs, reject tampering/replay/bad signatures/unsafe XML. Pass. |
| 13–16 | Grouped amounts, malformed/duplicate rows, empty dates and scheduled summary | Map exact amounts, reject bad rows with reason, accept empty optional date and generate summary. Pass. |
| 17–23 | Valid and wrong passwords, unauthenticated access, wrong role, injection, field and origin handling | Issue secure cookie only on valid login. Disallow unauthorized and invalid requests. Pass. |
| 24–26 | Student review and duplicates, scoped Affairs edits, CSV/JSON/XML | Show request in correct queue, reject duplicate/cross-office edit, audit staff, mask reports. Pass. |
| 27–32 | QR token, tampered/expired/stale slip, HOLD restriction, expired session, demo flag | Verify only a valid current slip. Refuse invalid or expired access and disable demo shortcuts outside demo mode. Pass. |

## Appendix H · User guide

1. **Student.** Select Student, review the deadline and status, open an office on hold, then request a review. Check Activity after the office makes a decision.
2. **Office staff.** Select Office staff, use In review or search by student ID, open the student, then save a decision with a reason. Student Affairs can edit memberships and equipment obligations from the same record.
3. **Registrar.** Select Registrar to see current HOLD counts, download masked reports, inspect rejected inputs, and view the audit trail.
4. **Slip verification.** Use More demo accounts → Cleared student and select Get clearance slip. Scan the QR on a device that can reach the Hub, or enter its code in Verify a clearance slip.

<div class="screenshots">
  <figure><img src="screens/student.png" alt="Student dashboard"><figcaption>Student dashboard with live starter-kit status.</figcaption></figure>
  <figure><img src="screens/staff.png" alt="Staff review queue"><figcaption>Student Affairs review queue after the student submits a request.</figcaption></figure>
  <figure><img src="screens/admin.png" alt="Registrar overview"><figcaption>Registrar reporting and import overview.</figcaption></figure>
  <figure><img class="phone" src="screens/verify.png" alt="Mobile slip verification"><figcaption>Signed clearance slip verified on a mobile viewport.</figcaption></figure>
</div>

## Appendix I · Team contributions

The team records actual member names, roles, requirements and their own commit references before submission. Suggested ownership from the course rubric is solution design, API development, data integration, security, and front end/QA. The four-person option shares front-end and QA responsibilities with the lead.
