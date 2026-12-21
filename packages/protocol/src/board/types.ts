/**
 * The board's own view types, for the shapes the app and the runner share
 * (decision AB-153). Types only: this package never calls the board, which
 * only the app's adapter (lib/board/) and the runner's (runner/src/board/) do.
 */
export type {
  ActorView,
  MessageView,
  TaskView,
  ThreadSummaryView,
} from "@vercel/board"
