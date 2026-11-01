// Function entry points referenced from manifest.yml.
export { handler } from './resolvers';
export { handler as issueCreatedHandler } from './trigger';
// DEV ONLY: live evaluation web trigger. Answers 404 unless the
// CARESIGNAL_EVAL_KEY Forge variable is set (see README.md).
export { handler as liveEvalHandler } from './eval/webtrigger';
