# Changelog

## 0.6.0-dev.0 (not released)

What the default branch has on top of the released 0.5.1. Never pack or install a file with this number.

- Text that a job sends to a session, or that a session returns to a job, cannot pass for a line of the Host: each of its lines starts with "> ", and the lines of the Host stand above it. They also say that this Host has not checked who may read it. A job's title is written as JSON on one line (#39).
- Failed starts are told, lost messages are found, and refusals say why (#35, #36).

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
