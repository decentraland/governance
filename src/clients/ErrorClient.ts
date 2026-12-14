import { ErrorService } from '../services/ErrorService'

/**
 * Error reports from the API clients (Snapshot, the transparency API, the LAND API…). They run on request paths,
 * so an outage of the service behind them fails every request: each message goes to Rollbar once per window, and
 * the rest are logged.
 */
export class ErrorClient {
  public static report(errorMsg: string, extraInfo?: Record<string, unknown>) {
    ErrorService.reportOncePerWindow(errorMsg, extraInfo)
  }
}
