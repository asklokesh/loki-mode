# Notifications

Loki sends a notice when a run asks a question, is blocked, opens a pull request or finishes. It also sends an alert when a run's spend crosses a warning share of its budget cap, or records no event for 15 minutes (`LOKI_STUCK_MIN` sets the minutes). There is no notify command to run: set a channel once and runs use it.

## Channels

A channel is set when its settings are present in the environment of the run, or of the Hub. `loki doctor --parts notices/<channel> --off` turns one off on this computer, and `--on` puts it back.

| Channel | Settings |
|---------|----------|
| `webhook` | `LOKI_WEBHOOK_URL` holds the address and `LOKI_WEBHOOK_SECRET` the key that signs each message. Without the secret nothing is sent. |
| `email` | `LOKI_SMTP_URL` holds the mail server (with the sign-in, when it needs one), `LOKI_NOTIFY_EMAIL_TO` who gets the mail (comma list) and `LOKI_NOTIFY_EMAIL_FROM` who it is from. |
| `slack` | `LOKI_SLACK_WEBHOOK_URL` holds the address, or `LOKI_SLACK_WEBHOOK_ENV` names the setting that does. |
| `teams` | `LOKI_TEAMS_WEBHOOK_URL` holds the address. |
| `desktop` | Nothing to set: see below. |

## On your own screen

A run started in a terminal on macOS, or on Linux with a display, shows the notice on that computer (with `osascript` or `notify-send`). It is not shown in CI or when the output is not a terminal. `LOKI_NOTIFY_DESKTOP=0` turns it off.

## Who is told, and in what order

- A question or a blocked run goes to one channel at a time and stops at the first that takes it.
- A question, a blocked run, a pull request or a finished run goes through the Hub first when the Hub has a channel: once to each person, on the channel they chose. Without a Hub or a Hub channel, a pull request or finished run goes to every channel the run has set.
- A budget or silent-run alert goes to every channel the run has set.
- Each person chooses their channels and their order in the Hub under Settings, Connections, "Where you are told". The Hub cannot show a notice on your screen, so `desktop` is not offered there.
- `LOKI_NOTIFY_ORDER` (a comma list of channel names) sets the order for anyone who has not chosen.
- `LOKI_E10_NOTIFY_TIMEOUT_MS` sets how long Loki waits for one channel (default 5000).

## Test a channel

```bash
loki doctor --parts                          # lists the notice channels and other parts
loki control notify test                     # a test notice through each channel that is set
loki control notify test --channel slack     # one channel only
```

The test exits 0 only when at least one notice arrived and none failed. The Hub page has a "Send a test notice" button too.

## Webhook signature and body

Each request carries `X-Loki-Signature: sha256=<hex>`, the HMAC-SHA256 of the raw request body keyed with `LOKI_WEBHOOK_SECRET`. A receiver recomputes it over the raw bytes and compares in constant time before trusting the body.

`X-Loki-Signature` does not cover the time, so an old request sent again still checks. Each request also carries `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64>` in the Standard Webhooks form: the HMAC-SHA256 of `id.timestamp.body`. A receiver that checks this one and refuses an old timestamp or an id it has seen is safe from a repeat. A secret that starts with `whsec_` is read for this header as that form says: the base64 after the prefix.

The body is JSON. A notice without an event body of its own carries `schema_version`, `source`, `event`, `timestamp`, `title`, `lines` and `link`.

## Not sent

1. Run `loki control notify test` and read the sentence next to each channel.
2. Check that both halves of a channel are set (address and secret, or mail server and recipient).
3. For `slack` and `teams`, check that the webhook address is still active.
