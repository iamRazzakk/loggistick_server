/**
 * Who on staff hears about a dashboard notice: every active super admin,
 * plus every active dispatcher allowed to view the notice's page and, for a
 * trip, whose data scope covers its Funding Source.
 *
 * Both lists are cached for STAFF_RECIPIENTS_TTL_MS (60 s) per process, so a
 * burst of events doesn't re-read every dispatcher's role and scope. A change
 * to roles, permissions, data scope or a ban clears the cache at once in this
 * process (invalidateStaffRecipients); other processes catch up within the TTL.
 */
import { USER_ROLES } from "../enums/user";
import { User, holdsRoleFilter } from "../app/modules/user";
import { DispatcherFrontendRoute, hasPermission } from "../util/permissionRouteList";
import { getDispatcherAllowedSet } from "./dispatcherRouteCache";
import { DataScope, getDataScope, isFundingSourceInScope } from "./dataScope";
import { staffRecipientsVersion } from "./staffRecipientCache";

export { invalidateStaffRecipients } from "./staffRecipientCache";

export type StaffMember = { _id: string; role: string };
type Dispatcher = { _id: string; allowed: Set<string>; scope: DataScope | null };

const DEFAULT_TTL_MS = 60_000;

/** Tests run with no cache (each test sets its own staff) unless they opt in. */
const ttlMs = () => {
  const raw = process.env.STAFF_RECIPIENTS_TTL_MS;
  if (raw !== undefined && raw !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return process.env.NODE_ENV === "test" ? 0 : DEFAULT_TTL_MS;
};

type Entry<T> = { at: number; version: number; value: Promise<T> };
type Slot<T> = { entry: Entry<T> | null };
const admins: Slot<StaffMember[]> = { entry: null };
const dispatchers: Slot<Dispatcher[]> = { entry: null };

const cached = <T>(slot: Slot<T>, load: () => Promise<T>): Promise<T> => {
  const ttl = ttlMs();
  const hit = slot.entry;
  if (hit && ttl > 0 && hit.version === staffRecipientsVersion() && Date.now() - hit.at < ttl) {
    return hit.value;
  }
  const entry: Entry<T> = { at: Date.now(), version: staffRecipientsVersion(), value: load() };
  slot.entry = ttl > 0 ? entry : null;
  // A failed load is not kept: the next call reads again.
  entry.value.catch(() => {
    if (slot.entry === entry) slot.entry = null;
  });
  return entry.value;
};

const loadAdmins = async (): Promise<StaffMember[]> => {
  const rows = await User.find({ isBanned: { $ne: true }, role: USER_ROLES.SUPER_ADMIN })
    .select("_id role")
    .lean<{ _id: unknown; role: string }[]>();
  return (rows ?? []).map((r) => ({ _id: String(r._id), role: r.role }));
};

// Dispatchers who may use the dashboard: page list or role (QA-17), and
// riders / drivers with added dashboard access (QA-18).
const loadDispatchers = async (): Promise<Dispatcher[]> => {
  const rows = await User.find({ isBanned: { $ne: true }, ...holdsRoleFilter(USER_ROLES.DISPATCHER) })
    .select("_id")
    .lean<{ _id: unknown }[]>();
  return Promise.all(
    (rows ?? []).map(async (r) => {
      const id = String(r._id);
      const [allowed, scope] = await Promise.all([
        getDispatcherAllowedSet(id),
        getDataScope({ id, role: USER_ROLES.DISPATCHER }),
      ]);
      return { _id: id, allowed, scope };
    }),
  );
};

const activeAdmins = () => cached(admins, loadAdmins);
const activeDispatchers = () => cached(dispatchers, loadDispatchers);

/**
 * Staff for one notice. `route`: the page a dispatcher must be allowed to
 * view (none = super admins only). `fundingSource`: the trip's Funding Source,
 * read only when a dispatcher with a limited scope needs it; undefined (or a
 * result of undefined) = not about a trip, every allowed dispatcher hears it.
 */
export const staffRecipients = async (opts: {
  route?: DispatcherFrontendRoute | null;
  fundingSource?: () => Promise<{ countyId: unknown } | undefined>;
}): Promise<StaffMember[]> => {
  const list = await activeAdmins();
  if (!opts.route) return [...list];
  const route = opts.route;
  let record: Promise<{ countyId: unknown } | undefined> | undefined;
  const allowed: StaffMember[] = [];
  for (const d of await activeDispatchers()) {
    if (!hasPermission(d.allowed, route, "view")) continue;
    if (d.scope && opts.fundingSource) {
      record ??= opts.fundingSource();
      const trip = await record;
      if (trip && !isFundingSourceInScope(d.scope, trip.countyId)) continue;
    }
    allowed.push({ _id: d._id, role: USER_ROLES.DISPATCHER });
  }
  return [...list, ...allowed];
};
