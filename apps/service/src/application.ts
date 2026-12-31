import { isHostAccessCommand, isPairedHostCommand, isPhoneGatewayCommand, type InstructionsSource, type SettingsRestoration, defaultApplicationPreferences, normalizeApplicationPreferences, GLOBAL_PROFILE_ID, MoguriError, type ApplicationCommand, type ApplicationConfiguration, type CommandEnvelope, type CommandResult, type EventInput, type UpdateQuery, type UpdateResponse } from "../../../packages/protocol/src/index.ts";
import { digest, EventStore } from "./store.ts";
import { StorageRelocation, type StorageOptions, type MaintenanceFacts } from "./storage-relocation.ts";
import { ApplicationUpdates, type UpdateOptions } from "./updates.ts";
import type { VirtualDiskRuntime } from "./virtual-disk.ts";
import type { PhoneGateway } from "./phone-gateway.ts";
import type { HostAccess } from "./host-access.ts";
import type { PairedHosts } from "./paired-hosts.ts";
import { InstructionsSync } from "./instructions-sync.ts";
import type { SettingsFileRuntime } from "./settings-file.ts";

export class ApplicationRuntime {
  private readonly global: EventStore;
  private state: ApplicationConfiguration;
  private closed = false;
  private closing?: Promise<void>;
  readonly storage: StorageRelocation;
  readonly updates: ApplicationUpdates;
  private readonly disk?: VirtualDiskRuntime;
  private readonly phone?: PhoneGateway;
  readonly instructions: InstructionsSync;
  /** Set right after construction; it saves and restores through this runtime's own commands. */
  settingsFile?: SettingsFileRuntime;
  constructor(store: EventStore, private readonly changed: () => void, private readonly native: { resourceBase: string; storage?: StorageOptions; updates?: UpdateOptions; facts: () => MaintenanceFacts; quiesce: () => void; disk?: VirtualDiskRuntime; phone?: PhoneGateway; hostAccess?: HostAccess; pairedHosts?: PairedHosts; configHome?: string }) {
    this.disk = native.disk;
    this.phone = native.phone;
    this.global = store.view(GLOBAL_PROFILE_ID);
    const event = this.global.events().findLast((event) => event.event_type === "application.configured");
    if (event?.event_type === "application.configured" && (!Number.isSafeInteger(event.payload.revision) || event.payload.revision < 0)) {
      throw new MoguriError("application_configuration_corrupt", "The retained application preference revision is invalid. Original state was preserved.", 409);
    }
    this.state = event?.event_type === "application.configured" ?
      { revision: event.payload.revision, values: normalizeApplicationPreferences(event.payload.values) } :
      { revision: 0, values: defaultApplicationPreferences() };
    this.instructions = new InstructionsSync(this.global, native.configHome, changed);
    this.updates = new ApplicationUpdates(this.global, native.resourceBase, native.updates, () => this.state.values.automaticUpdates, changed);
    this.storage = new StorageRelocation(this.global, native.resourceBase, native.storage, () => {
      if (this.updates.hasPendingInstallation()) throw new MoguriError("update_install_pending", "Inspect the original installation before whole-store relocation. Its independent helper/backup cannot be moved or replayed.", 409);
      return native.facts();
    }, changed, native.quiesce);
  }
  configuration(): ApplicationConfiguration {
    return structuredClone(this.state);
  }
  receipt(envelope: CommandEnvelope): CommandResult | undefined {
    return this.global.receipt(envelope.id, digest(JSON.stringify({ profileId: envelope.profileId, command: envelope.command })));
  }
  dispatch(envelope: CommandEnvelope, command: ApplicationCommand): CommandResult | Promise<CommandResult> {
    if (this.closed) throw new MoguriError("shutting_down", "Application maintenance is closing. No global preference was changed.", 503);
    const hash = digest(JSON.stringify({ profileId: envelope.profileId, command }));
    const receipt = this.global.receipt(envelope.id, hash); if (receipt) return receipt;
    if (command.type !== "application.configure") {
      const finish = Object.assign((events: EventInput[], result: CommandResult = {}) => {
        this.global.commit(events, { id: envelope.id, digest: hash, result }); this.changed(); return result;
      }, { intent: { id: envelope.id, digest: hash } });
      if (command.type === "application.virtual_disk.configure") {
        if (!this.disk) throw new MoguriError("virtual_disk_unsupported", "This service has no virtual disk runtime. Nothing was created.", 409);
        return this.disk.configure(command, finish);
      }
      if (isPhoneGatewayCommand(command)) {
        if (!this.phone) throw new MoguriError("phone_gateway_unsupported", "This service has no phone gateway. Nothing was changed.", 409);
        return this.phone.dispatch(envelope, command, finish);
      }
      if (isHostAccessCommand(command) || isPairedHostCommand(command)) {
        const { hostAccess, pairedHosts } = this.native;
        if (!hostAccess || !pairedHosts) throw new MoguriError("host_access_unsupported", "This service cannot work with other computers. Nothing was changed.", 409);
        return isHostAccessCommand(command) ? hostAccess.dispatch(envelope, command, finish) : pairedHosts.dispatch(command, finish);
      }
      if (command.type === "application.instructions.sync") return this.instructions.sync().then(() => finish([]));
      if (command.type === "application.settings.import") {
        if (!this.settingsFile) throw new MoguriError("settings_file_unavailable", "Settings files are not ready yet. Nothing was imported.", 503);
        return this.settingsFile.import(command, (restoration: SettingsRestoration) => finish([{ event_type: "application.settings_restored", profile_id: GLOBAL_PROFILE_ID, payload: { restoration } }], { id: restoration.id }));
      }
      return this.updates.execute(command, finish);
    }
    const current = this.configuration();
    if (current.revision !== command.expectedRevision) throw new MoguriError("application_configuration_changed", "Application preferences changed. Reload the actual root revision before saving.", 409);
    const { instructionsSource: change, ...changes } = command.changes;
    const instructionsSource: InstructionsSource | undefined = change ? this.instructions.validate(change) : change === null ? undefined : current.values.instructionsSource;
    const { instructionsSource: _replaced, ...kept } = current.values;
    const next = { revision: current.revision + 1, values: { ...kept, ...changes, ...(instructionsSource ? { instructionsSource } : {}) } }, result = { revision: next.revision };
    this.global.commit([{ event_type: "application.configured", profile_id: GLOBAL_PROFILE_ID, payload: next }], { id: envelope.id, digest: hash, result });
    this.state = next;
    this.instructions.follow(instructionsSource ?? null);
    this.changed(); return result;
  }
  async updateQuery(query: UpdateQuery): Promise<UpdateResponse> {
    switch (query.type) {
      case "application.update.status": return { type: query.type, update: this.updates.status() };
      case "application.update.history": return { type: query.type, updates: this.updates.history() };
      case "application.update.read": return { type: query.type, update: this.updates.read(query.id) };
      case "application.update.install_preview": return { type: query.type, review: await this.updates.installPreview(query.id) };
    }
  }
  close(preserveInstaller = false): Promise<void> {
    this.closed = true;
    this.closing ??= Promise.all([this.settingsFile?.close(), this.instructions.close(), this.updates.close(preserveInstaller), this.disk?.close()]).then(() => { if (this.global.db.isOpen) this.global.close(); })
      .catch((error: unknown) => { this.closing = undefined; throw error; });
    return this.closing;
  }
}
