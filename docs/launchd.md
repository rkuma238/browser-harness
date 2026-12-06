# Running the scripted report on a timer (macOS)

Two launchd agents: one keeps the server alive, one hits the task endpoint daily.

Create `~/Library/LaunchAgents/com.<you>.browser-harness.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.<you>.browser-harness</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/ABSOLUTE/PATH/TO/browser-harness/server.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/ABSOLUTE/PATH/TO/browser-harness/logs/server.log</string>
  <key>StandardErrorPath</key><string>/ABSOLUTE/PATH/TO/browser-harness/logs/server.log</string>
</dict>
</plist>
```

And `~/Library/LaunchAgents/com.<you>.harness-daily.plist` for the 09:00 trigger:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.<you>.harness-daily</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-c</string>
    <string>open -gja "Google Chrome"; sleep 25; /usr/bin/curl -s -m 600 -X POST http://localhost:3456/api/tasks/daily-billing/run</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
</dict>
</plist>
```

Load them:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.<you>.browser-harness.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.<you>.harness-daily.plist
```

Chrome must be running with the extension connected for the browser steps to work; the `open -gja` line starts it in the background if it isn't.
