/// Plugin records (src/lib/db/types.ts PluginRecordDoc, src/lib/plugin-records.ts):
/// one generic collection for every plugin's `keel-board data` records, as
/// Firestore's `pluginRecords/{uid}`. `data` holds the whole record (its own
/// `data` up to 900,000 bytes as JSON, plus the small fields), the other columns
/// mirror what is filtered on (`coll` is the record's `collection`: PocketBase
/// keeps that word for itself). A collection that already exists is left as it is.
migrate(
  (app) => {
    const ensure = (name, fields, indexes) => {
      try {
        app.findCollectionByNameOrId(name);
        return;
      } catch (_) {
        // missing: create it below
      }
      app.save(
        new Collection({
          type: 'base',
          name,
          listRule: '',
          viewRule: '',
          createRule: '',
          updateRule: '',
          deleteRule: '',
          fields,
          indexes,
        }),
      );
    };
    ensure(
      'plugin_records',
      [
        { type: 'text', name: 'uid', required: true, max: 255 },
        { type: 'text', name: 'plugin', required: true, max: 255 },
        { type: 'text', name: 'coll', required: true, max: 255 },
        { type: 'text', name: 'projectKey', max: 255 },
        { type: 'text', name: 'device', max: 255 },
        { type: 'text', name: 'createdAt', max: 64 },
        { type: 'text', name: 'updatedAt', max: 64 },
        { type: 'json', name: 'data', maxSize: 2000000 },
      ],
      [
        'CREATE UNIQUE INDEX idx_plugin_records_uid ON plugin_records (uid)',
        'CREATE INDEX idx_plugin_records_lookup ON plugin_records (plugin, coll, projectKey)',
      ],
    );
  },
  (app) => {
    try {
      app.delete(app.findCollectionByNameOrId('plugin_records'));
    } catch (_) {
      // already gone
    }
  },
);
