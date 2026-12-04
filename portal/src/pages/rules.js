import { notBuiltYet, segmentMatcher } from './stub.js';

// /rules, /rules/{ruleSlug} — Rule feedback.
export const routes = [{
  name: 'rules',
  match: segmentMatcher('rules', 'ruleSlug'),
  handle: notBuiltYet('Rule feedback'),
}];
