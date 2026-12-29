// Barrel kept minimal: domain services are imported directly or dynamically
// so Rollup can split lazy chunks off the eager App graph.
export * from './velocity';
export * from './storage';
export { activityTracker } from './activity-tracker';
export * from './country-instability';
export * from './data-freshness';
