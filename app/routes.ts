import { index, route, type RouteConfig } from '@react-router/dev/routes';

export default [
  index('routes/home.tsx'),
  route('packages/:ns?', 'routes/packages.tsx'),
  route('packages/:ns/:name', 'routes/package.tsx'),
  route('packages/:ns/:name/:version', 'routes/version.tsx'),
  route('review/:ns/:name/:version', 'routes/review.tsx'),
  route('reviewers', 'routes/reviewers.tsx'),
  route('bounty', 'routes/bounty.tsx'),
] satisfies RouteConfig;
