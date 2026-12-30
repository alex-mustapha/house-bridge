// Discord slash-command definitions, shared by the in-Worker /register-commands
// endpoint and the standalone scripts/register-commands.js. Edit here, then
// re-register (hit /register-commands?key=... or run the script).

export const COMMANDS = [
  {
    name: "tasks",
    description: "List active Linear tasks assigned to a person",
    options: [
      { type: 6, name: "user", description: "Whose tasks to show (defaults to you)", required: false },
    ],
  },
  {
    name: "project",
    description: "List open issues in a project",
    options: [
      { type: 3, name: "project", description: "Which project", required: true, autocomplete: true },
    ],
  },
  {
    name: "unassigned",
    description: "List open issues with no assignee (excludes recurring templates)",
    options: [],
  },
  {
    name: "chores",
    description: "One-off chore changes (pause, skip, add, done)",
    options: [
      {
        type: 1, // SUB_COMMAND
        name: "pause",
        description: "Pause a person's or one chore's chores (whole household needs everyone:true)",
        options: [
          { type: 3, name: "user", description: "Pause just this person (sick/away)", required: false, autocomplete: true },
          { type: 3, name: "chore", description: "Pause just this chore", required: false, autocomplete: true },
          { type: 5, name: "everyone", description: "Pause the WHOLE household (archives all chores in the window)", required: false },
          { type: 3, name: "from", description: "Start date YYYY-MM-DD (default today)", required: false },
          { type: 3, name: "to", description: "End date YYYY-MM-DD (default: indefinite)", required: false },
        ],
      },
      {
        type: 1,
        name: "resume",
        description: "Clear pauses (no scope = all; or pass user/chore)",
        options: [
          { type: 3, name: "user", description: "Resume just this person", required: false, autocomplete: true },
          { type: 3, name: "chore", description: "Resume just this paused chore", required: false, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "pauses",
        description: "Show what's currently paused (holds + paused chores)",
      },
      {
        type: 1,
        name: "weight",
        description: "View or adjust rotation load skew between people",
        options: [
          { type: 3, name: "user", description: "Whose weight", required: false, autocomplete: true },
          { type: 4, name: "value", description: "New weight (higher = more chores)", required: false },
          { type: 5, name: "reset", description: "Reset this person to the default weight", required: false },
        ],
      },
      {
        type: 1,
        name: "help",
        description: "How to use the /chores commands",
      },
      {
        type: 1,
        name: "skip",
        description: "Skip a chore this time (archives the current copy)",
        options: [
          { type: 3, name: "chore", description: "Which chore", required: true, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "done",
        description: "Mark a chore done",
        options: [
          { type: 3, name: "chore", description: "Which chore", required: true, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "claim",
        description: "Take ownership of a chore (assigns it to you)",
        options: [
          { type: 3, name: "chore", description: "Which chore", required: true, autocomplete: true },
          { type: 3, name: "assignee", description: "Assign to someone else instead of you", required: false, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "needswork",
        description: "Done, but a detail was missed — remind whoever did it next time it's theirs",
        options: [
          { type: 3, name: "chore", description: "Which chore", required: true, autocomplete: true },
          { type: 3, name: "note", description: "What was missed (optional)", required: false },
          { type: 5, name: "clear", description: "Remove the note instead", required: false },
        ],
      },
      {
        type: 1,
        name: "cancel",
        description: "Drop a chore you've decided not to do (not counted as done)",
        options: [
          { type: 3, name: "chore", description: "Which chore", required: true, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "unclaim",
        description: "Drop one of your chores back to the unassigned pool",
        options: [
          { type: 3, name: "chore", description: "Which of your chores", required: true, autocomplete: true },
        ],
      },
      {
        type: 1,
        name: "calendar",
        description: "Get the calendar-subscription links for your chores",
      },
      {
        type: 1,
        name: "sync",
        description: "Re-run the weekly generation now (idempotent — picks up new/changed templates)",
      },
      {
        type: 1,
        name: "reshuffle",
        description: "Re-rotate upcoming chores so each one alternates between you again",
      },
      {
        type: 1,
        name: "leisure",
        description: "Private: log that you're starting your own time, and whether chores were clear",
        options: [
          { type: 3, name: "note", description: "Optional note (what you're doing)", required: false },
        ],
      },
      {
        type: 1,
        name: "add",
        description: "Add a one-off chore",
        options: [
          { type: 3, name: "title", description: "Chore title", required: true },
          { type: 3, name: "due", description: "Due date YYYY-MM-DD (default today)", required: false },
          { type: 3, name: "assignee", description: "Who to assign; default unassigned", required: false, autocomplete: true },
        ],
      },
    ],
  },
  {
    name: "admin",
    description: "Operator toolkit — the keyed HTTP endpoints, without the curl",
    options: [
      { type: 1, name: "digest", description: "Repost today's chore list to the channel" },
      { type: 1, name: "recap", description: "Post the weekly recap now" },
      { type: 1, name: "dashboard", description: "Post + pin the stats dashboard link in #recap" },
      { type: 1, name: "cap", description: "Linear free-plan issue usage and what's consuming it" },
      {
        type: 1,
        name: "templates",
        description: "What the engine parses for a recurring template (omit for all)",
        options: [
          { type: 3, name: "chore", description: "Template title (partial)", required: false, autocomplete: true },
        ],
      },
      { type: 1, name: "botcheck", description: "Diagnose the bot token / digest channel" },
      {
        type: 1,
        name: "archive",
        description: "Archive finished chores older than the retention window (dry run by default)",
        options: [
          { type: 5, name: "confirm", description: "Actually archive (default: dry run)", required: false },
        ],
      },
      {
        type: 1,
        name: "insights",
        description: "Post the chore review now — recommendations from the log (default: all time)",
        options: [
          {
            type: 4,
            name: "timeframe",
            description: "How far back to look (default: all time)",
            required: false,
            choices: [
              { name: "All time", value: 0 },
              { name: "Last 30 days", value: 30 },
              { name: "Last 90 days", value: 90 },
              { name: "Last 6 months", value: 180 },
              { name: "Last year", value: 365 },
            ],
          },
          { type: 5, name: "preview", description: "Show it here instead of posting to #recap", required: false },
        ],
      },
      { type: 1, name: "cron", description: "Run the full daily cron now (generates + sweeps)" },
      { type: 1, name: "register", description: "Re-register slash commands after a deploy" },
    ],
  },
  {
    name: "watch",
    description: "The watchlist \u2014 films and shows queued up, oldest first",
    options: [
      {
        type: 1,
        name: "list",
        description: "Show the queue (default)",
        options: [
          {
            type: 3,
            name: "show",
            description: "Which part of the list (default: still queued)",
            required: false,
            choices: [
              { name: "Queued", value: "queued" },
              { name: "In progress", value: "watching" },
              { name: "Watched", value: "watched" },
              { name: "Dropped", value: "dropped" },
              { name: "Everything", value: "all" },
            ],
          },
        ],
      },
      {
        type: 1,
        name: "add",
        description: "Add something to the back of the queue",
        options: [
          { type: 3, name: "title", description: "What to watch \u2014 or paste a link here", required: true },
          { type: 3, name: "url", description: "Link, if it is not already in the title", required: false },
          {
            type: 3,
            name: "kind",
            description: "Film or show (optional)",
            required: false,
            choices: [
              { name: "Movie", value: "movie" },
              { name: "Show", value: "show" },
              { name: "Something else", value: "other" },
            ],
          },
        ],
      },
      {
        type: 1,
        name: "next",
        description: "What is at the top of the queue right now",
      },
      {
        type: 1,
        name: "random",
        description: "Pick something at random, for when the top of the queue is not it",
      },
      {
        type: 1,
        name: "sync",
        description: "Pull in anything posted to #watchlist that is not on the list yet",
        options: [
          {
            type: 4,
            name: "history",
            description: "Also import this many older messages (one-off; default is new posts only)",
            required: false,
          },
        ],
      },
    ],
  },
  // MESSAGE command (type 3): adds a right-click \u2192 Apps entry on any message, so
  // a link pasted into the channel the usual way becomes a queue item in one
  // click. This is the whole reason the feature does not need a new habit --
  // and it only works because a context-menu invocation arrives at the same
  // interactions endpoint as a slash command, which a Worker can serve.
  {
    name: "Add to watchlist",
    type: 3,
  },
];
