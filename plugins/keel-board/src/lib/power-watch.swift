// power-watch.swift — the Mac's sleep and wake, one line each on stdout, for
// the keel-board daemon (lib/power.ts compiles and runs it):
//
//   ready   once, when it listens
//   sleep   the Mac is about to sleep (NSWorkspace.willSleepNotification)
//   wake    the Mac woke up for the person (NSWorkspace.didWakeNotification)
//   screens the screens woke up (NSWorkspace.screensDidWakeNotification)
//
// Neither comes in a DarkWake (Power Nap, maintenance wakes: timers run, the
// network may be down; on power they can last over an hour), so the daemon stays
// paused through those. `screens` also comes after a display-only sleep; the
// daemon uses it only to resume when a wake notice was missed. No sleep notice
// comes when a DarkWake goes back to sleep, which needs none: it stays paused.
// It exits when stdin closes: the daemon is gone.
import AppKit
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
func say(_ line: String) {
  print(line)
  fflush(stdout)
}

let center = NSWorkspace.shared.notificationCenter
let sleepObserver = center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in say("sleep") }
let wakeObserver = center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in say("wake") }
let screensObserver = center.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { _ in say("screens") }

// The parent's end of the pipe: EOF means the daemon has gone.
Thread.detachNewThread {
  while FileHandle.standardInput.availableData.count > 0 {}
  exit(0)
}

say("ready")
withExtendedLifetime([sleepObserver, wakeObserver, screensObserver]) {
  RunLoop.main.run()
}
