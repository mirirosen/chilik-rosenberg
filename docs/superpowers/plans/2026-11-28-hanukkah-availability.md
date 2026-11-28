# Hanukkah emphasis and availability continuity

**Goal:** Highlight that the Hanukkah culinary tour is a menorah tour and prevent false availability outages at the30s expiry boundary.
**Architecture:** Shared bilingual holiday copy and verified holiday-evening ranges for the supported2026–28 horizon on existing marketing/booking surfaces. Refresh the existing public hook before returned expiry while retaining all server validation, capacity checks, expiry, failure-close, stale-response protection and cleanup.
**Tech Stack:** React, Vite, Vitest, Intl Hebrew calendar, existing Firebase Hosting.
**Spec:** Chilik user requests28Nov2026, with standing separate Codex review before publication and registration/payment verification without a real charge.

## Constraints and review focus
No prices, capacities, booking horizon, private-overlap rules, Functions, customer data, analytics consent or service promises change. Root implements on codex/hanukkah-availability-20261128; one fresh Codex reviewer gates exact candidate. Hosting-only publication follows tests, build and GO; preserve rollback. No real account/order/payment/purchase or contact messages.
Review30s data plus delayed requests, genuine failure/expiry, cleanup/stale responses, holiday evening boundaries, HE/EN mobile action visibility and existing payment invariants.

## Work
- [ ] Reproduce the expiry gap with a failing delayed-response hook regression.
- [ ] Refresh before expiry, capped at existing30s cadence, with bounded retry and independent expiry safety.
- [ ] Add concise HE/EN Hanukkah/menorah emphasis near hero and booking choices, and label only actual Hanukkah tour evenings. Preserve existing navigation/availability.
- [ ] Run public+booking suites, production builds, boundaries, mobile/desktop bilingual checks and intercepted payment flows.
- [ ] Independent Codex exact-candidate review; resolve material findings.
- [ ] Hosting-only publish after GO; verify live artifact and flows without charges; save private receipt/checkpoint.

## Evidence already observed28Nov
GSC20–26Nov vs13–19Nov:80vs125clicks,1003vs854impressions (device-export partition sum),CTR8%vs14.6%,position7.1vs3.4. All4newpages independently indexed/selfcanonical. סיור קולינרי כשר:8impressions,0clicks,position13.38. More visibility is not yet improved clicks or proof of release causality.
GA4hilik-site541673749/G-CXTM7ZJZYX,20–26Nov:106users,121sessions,179views;78organic search,22direct,13social,4video,4referral,1unassigned. Calendar46users,selectdate9,begin_booking4,WhatsApp2,phone1;no begin_checkout/purchase in all10event rows. booking_error1128events/30users,mostly availability_unavailable/date_selection. These are measured events/users, not a verified sequential funnel or actual sales. GA4reconnected16Nov: no continuous full previous-week comparison.
Public anonymous GET:HTTP200,correctCORS,109rows,28506ms remaining validity,5873ms request.10Dec30/30available,17Dec27/30available,3Decblocked. Hook polls30s so routine data expiry can precede refresh completion. Do not assert this accounts for every historical error.
Business fact from user: Hanukkah tour is a menorah tour. Calendar source https://www.hebcal.com/holidays/chanukah-2026 :4Dec sunset–12Dec nightfall;10Dec evening is in holiday. No extra food/stops/prices promised.
Browser QA observed a pre-existing selected/hover CSS conflict: pale hover background retained white selected text. Keep the existing dark selected background while hovered; verify actual text contrast. Initial compiled8payment flows passed with0errors/0unexpectedwrites; final CSS candidate needs rebuild and refreshed screenshots.
