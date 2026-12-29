export type MilitaryBaseRecordType =
  | 'us-nato'
  | 'china'
  | 'russia'
  | 'uk'
  | 'france'
  | 'india'
  | 'italy'
  | 'uae'
  | 'japan';

export interface MilitaryBaseRecord {
  id: string;
  name: string;
  lat: number;
  lon: number;
  type: MilitaryBaseRecordType;
  description?: string;
  country?: string;
  arm?: string;
  status?: 'active' | 'planned' | 'controversial' | 'closed';
  source?: string;
}

export declare const MILITARY_BASES_EXPANDED: MilitaryBaseRecord[];
