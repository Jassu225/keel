/// The message board on PocketBase (src/lib/db/types.ts DeviceCommandDoc):
/// `device_commands`, one row per command a device's daemon is asked to run,
/// keyed by our own `uid`. `to` (the device that runs it), `status` and
/// `createdAt` are mirrored out of `data` so a reader can filter and sort on
/// them; the doc itself is in `data`. The shape matches Firestore's
/// deviceCommands/{uid}. PocketBase is one device's local store, so the rows
/// are the commands for this device. A collection that already exists is left
/// as it is.
migrate(
  (app) => {
    try {
      app.findCollectionByNameOrId('device_commands');
      return;
    } catch (_) {
      // missing: create it below
    }
    app.save(
      new Collection({
        type: 'base',
        name: 'device_commands',
        listRule: '',
        viewRule: '',
        createRule: '',
        updateRule: '',
        deleteRule: '',
        fields: [
          { type: 'text', name: 'uid', required: true, max: 255 },
          { type: 'text', name: 'to', max: 255 },
          { type: 'text', name: 'status', max: 32 },
          { type: 'text', name: 'createdAt', max: 64 },
          { type: 'json', name: 'data', maxSize: 2000000 },
        ],
        indexes: ['CREATE UNIQUE INDEX idx_device_commands_uid ON device_commands (uid)'],
      }),
    );
  },
  (app) => {
    try {
      app.delete(app.findCollectionByNameOrId('device_commands'));
    } catch (_) {
      // already gone
    }
  },
);
