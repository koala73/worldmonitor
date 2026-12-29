export type MilitaryFlightsModule = Pick<
  typeof import('@/services/military-flights'),
  | 'fetchMilitaryFlights'
  | 'startFlightHistoryCleanup'
  | 'stopFlightHistoryCleanup'
>;

/**
 * Raised by getMilitaryFlightsModule() when the lazy flight runtime is torn
 * down (App.destroy) while the module load is in flight, or when a flight call
 * lands after teardown. Mirrors VesselRuntimeStoppedError in
 * military-vessels-lazy.ts.
 */
export class FlightRuntimeStoppedError extends Error {
  constructor() {
    super('Military flight runtime stopped before lazy module finished loading');
    this.name = 'FlightRuntimeStoppedError';
  }
}

export function isFlightRuntimeStoppedError(error: unknown): error is FlightRuntimeStoppedError {
  return error instanceof FlightRuntimeStoppedError;
}

let militaryFlightsModulePromise: Promise<MilitaryFlightsModule> | null = null;
let militaryFlightsModule: MilitaryFlightsModule | null = null;
let flightRuntimeEnabled = true;
let flightRuntimeEpoch = 0;

function loadMilitaryFlightsModule(): Promise<MilitaryFlightsModule> {
  militaryFlightsModulePromise ??= import('@/services/military-flights')
    .then((module) => {
      militaryFlightsModule = module;
      return module;
    })
    .catch((err) => {
      militaryFlightsModulePromise = null;
      throw err;
    });
  return militaryFlightsModulePromise;
}

export function enableFlightRuntime(): void {
  flightRuntimeEnabled = true;
}

export async function getMilitaryFlightsModule(): Promise<MilitaryFlightsModule> {
  const epoch = flightRuntimeEpoch;
  const module = await loadMilitaryFlightsModule();
  if (!flightRuntimeEnabled || epoch !== flightRuntimeEpoch) {
    module.stopFlightHistoryCleanup();
    throw new FlightRuntimeStoppedError();
  }
  module.startFlightHistoryCleanup();
  return module;
}

export function stopLoadedFlightHistoryCleanup(): void {
  flightRuntimeEnabled = false;
  flightRuntimeEpoch++;
  if (militaryFlightsModule) {
    militaryFlightsModule.stopFlightHistoryCleanup();
  }
}
