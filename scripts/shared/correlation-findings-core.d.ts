import type { ClusteredEventCore } from './news-clustering-core.js';

export type CorrelationFindingSourceType = 'wire' | 'gov' | 'intel' | 'mainstream' | 'market' | 'tech' | 'other' | 'unknown';

export interface TopicVelocityPoint {
  timestamp: number;
  velocity: number;
}

export interface CorrelationFindingSignal<T extends 'convergence' | 'triangulation' | 'velocity_spike'> {
  id: string;
  type: T;
  title: string;
  description: string;
  confidence: number;
  timestamp: Date;
  data: {
    newsVelocity?: number;
    relatedTopics?: string[];
    baseline?: number;
    multiplier?: number;
    explanation?: string;
  };
}

export declare const TOPIC_BASELINE_WINDOW_MS: number;
export declare const TOPIC_BASELINE_SPIKE_MULTIPLIER: number;
export declare const TOPIC_HISTORY_MAX_POINTS: number;

export declare function pruneVelocityHistory(history: TopicVelocityPoint[], now: number): TopicVelocityPoint[];
export declare function updateTopicVelocityHistory(
  previousHistory: Map<string, TopicVelocityPoint[]>,
  newsTopics: Map<string, number>,
  now: number,
  maxPoints?: number,
): Map<string, TopicVelocityPoint[]>;
export declare function detectConvergence(
  events: ClusteredEventCore[],
  getSourceType: (source: string) => CorrelationFindingSourceType,
  isRecentDuplicate: (key: string) => boolean,
  markSignalSeen: (key: string) => void,
  now?: number,
): CorrelationFindingSignal<'convergence'>[];
export declare function detectTriangulation(
  events: ClusteredEventCore[],
  getSourceType: (source: string) => CorrelationFindingSourceType,
  isRecentDuplicate: (key: string) => boolean,
  markSignalSeen: (key: string) => void,
  now?: number,
): CorrelationFindingSignal<'triangulation'>[];
export declare function detectVelocitySpikes(
  newsTopics: Map<string, number>,
  previousHistory: Map<string, TopicVelocityPoint[]>,
  isRecentDuplicate: (key: string) => boolean,
  markSignalSeen: (key: string) => void,
  now?: number,
): CorrelationFindingSignal<'velocity_spike'>[];
