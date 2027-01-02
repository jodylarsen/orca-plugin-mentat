/** The host names of a session and the host settings (docs/session-driver.md §10). Pure, and imported by the guards of the core. */
import { LOCAL_HOST } from './driver-place'

/** The names in a host setting: separated by commas, tabs or line breaks. */
export function hostList(text: string): Set<string> {
  return new Set(text.split(/[,\t\r\n]+/).map((name) => name.trim()).filter(Boolean))
}

/** Whether a host setting names this host, by its ID or by its name, whole. */
export const isHostOff = (names: ReadonlySet<string> | undefined, { host, label }: { host: string; label: string }): boolean => names?.has(host) === true || names?.has(label) === true

/** The names a session's host goes by, or undefined for a session of this machine. */
export function hostNamesOf({ host, hostLabel }: { host: string; hostLabel?: string }): readonly string[] | undefined {
  return host === LOCAL_HOST ? undefined : [host, ...(hostLabel && hostLabel !== host ? [hostLabel] : [])]
}

/** Whether the driver may act where these names say. This machine needs no setting; a paired host is observed until a setting names it. */
export function actsOnHost(actHosts: ReadonlySet<string> | undefined, names: readonly string[] | undefined): boolean {
  return names === undefined || names.some((name) => actHosts?.has(name) === true)
}
