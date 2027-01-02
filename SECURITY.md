# Security policy

## Report a vulnerability

Email **pearcrowapp@gmail.com** with "Security" in the subject, the steps to reproduce it and its impact. Please don't open a public issue.

We reply within 3 business days, fix confirmed issues as a priority and credit you if you want. Please don't access other people's data, run denial-of-service tests or publish the issue before it's fixed.

## What is covered

- The Pearcrow script (`probe/pearcrow.js`) and the copy served at `https://pearcrow.com/cloud.js`
- The `stillworks` command-line tool and the GitHub Action in this repository
- pearcrow.com

Fixes go into the latest version. Older versions don't get separate fixes.

## What the script does with data

- **Without a Cloud key:** it sends nothing. Without `?pearcrow` in the address, it stops at once.
- **With a Cloud key (`data-key`):** it sends the failures your visitors hit to pearcrow.com, after removing address parameters and the keys, tokens and emails it recognizes.

The full policy, including what we keep, for how long and what we don't have, is at [pearcrow.com/security](https://pearcrow.com/security).
