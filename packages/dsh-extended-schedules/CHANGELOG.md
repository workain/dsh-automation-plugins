# Changelog

## 0.5.4

- Support for the core build with workain/deepseek-harness#127 (another dsh-subagent). Without this version no scheduled task runs on that build.

Nothing else changes. It runs on the same core builds as 0.5.3 too. No stored format changes.

## 0.5.3

- On a Host of an organization an agent creates, changes, starts, cancels or deletes a job only if everybody who wrote in its turn may do that on the page, in every session the job uses. The role of this moment counts (see the private tracker). After a restart, an agent can change jobs for a person only once that person has opened DSH again.
- On a Host of an organization, rights are checked at each run: a job's report is delivered after the Host has checked the rights of everybody who set the job: each of them may read the sessions that the job uses, and may read and write in the session that gets the report. The roles of that moment count. The agent and the report now say what was checked, so a job that reads one session and reports to another one delivers its content (#49).
- A run that does not pass reads nothing and starts no model. The page, the history and a notice in the job's own session say why and what helps, in English and Russian (#49).
- **Jobs without a known setter must be created again**, for example those created before 0.4.0, unless they use one existing session only. `node list-jobs-without-setter.mjs FOLDER` lists them before the update; FOLDER holds `extended_schedules.json` (#49).
- After a restart of the Host, the member list of harness-control counts until a person has opened DSH again (#49).
- The text of a job is marked like all other text that is not from the Host (#49).
- A job's prompt runs only with the limits of its job. If that is not possible, the run counts as not run, the history says why, and a repeating job goes on at its next due time. Messages of people run as usual.
- A notice about a refused run starts no turn and says that the order is cancelled. The notice about an interrupted run goes to the report's session only after the same check as a report.
- Who only pauses a job is no longer recorded as one of its setters. Who changes it, turns it on or starts it still is.
- What a plugin wrote in the name of a person (`source.via`) does not count as a message of that person, on every Host.
- Reminders, dsh's note about a changed task and the answers of the job tools hold no raw U+0085, U+2028 or U+2029, also without the session messenger.
- The report of a run that did not complete says that it may hold an error message of this Host. A report with very many short lines stays within 16,000 characters of text.
- Support for the core build with workain/deepseek-harness#94 (another dsh-subagent).

As before, a one-time job is off after its run was cut off, for example by a stop of the Host, and has to be set again.

Same schedule files as 0.5.2: core builds up to 54, also 55 and 56, which have the schedule files of 54. No stored format changes.

## 0.5.2

- Text that a job sends to a session, or that a session returns to a job, cannot pass for a line of the Host: each of its lines starts with "> ", and the lines of the Host stand above it. They also say that this Host has not checked who may read it. A job's title is written as JSON on one line (#39).

Same core builds as 0.5.1. No stored format changes.

## 0.5.1

- Two tasks that run in the same session no longer fail each other. A due task waits while another one runs in its session, and starts right after it, the longest waiting first. Before, the second start failed with `worker already bound`, and a one-time task was switched off without ever running (#32).
- The page, the tools and the catalog show that a task waits. "Run now" in a busy session is refused at once with `session-busy-with-another-task` (#32).
- If due times passed while a task waited, it runs once for the latest one, and the history says so (#32).
- A one-time task that waits is not lost by a restart (#32).
- Going back to 0.4.0 after a normal stop: that version pauses each task whose run the stop cut off, also a cancelled one, as after a crash. A person can turn it on again after a look at its history.

Same core builds as 0.5.0. No stored format changes.

## 0.5.0

- A task whose run was cut off by a stop goes on at its next due time, with one notice (#28).
- The page works for people of an organization, with the rights they have on the sessions (#28).
- Support for core build 54 (#30).

## 0.4.0

- Each task records who set it, and the messenger applies that person's rights (#20).
- Support for core build 53, and a clear error on a core build that is not supported (#14).
