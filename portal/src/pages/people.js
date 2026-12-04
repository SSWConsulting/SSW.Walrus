import { notBuiltYet, segmentMatcher } from './stub.js';

// /people, /people/{nameSlug} — People.
export const routes = [{
  name: 'people',
  match: segmentMatcher('people', 'nameSlug'),
  handle: notBuiltYet('People'),
}];
