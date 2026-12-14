/// A project's profile on PocketBase (src/lib/db/types.ts ProjectDoc.profile*, ProfileVersionDoc;
/// docs/project-layers-contract.md section 6): `projects` gains `profile` (json), `profileUpdatedAt` and
/// `profileUpdatedBy` (text), mirrored out of `data` like `projectKey`, and `profile_versions` holds
/// the earlier versions (the newest 10 per project are kept by the daemon), the doc in `data`.
/// PocketBase is one Mac's own store, so `profileUpdatedAt` is that Mac's clock (see the provider).
/// Safe to run twice: a field or collection that is already there is left as it is.
migrate(
  (app) => {
    const projects = app.findCollectionByNameOrId('projects');
    if (!projects.fields.getByName('profile')) projects.fields.add(new JSONField({ name: 'profile', maxSize: 2000000 }));
    if (!projects.fields.getByName('profileUpdatedAt')) projects.fields.add(new TextField({ name: 'profileUpdatedAt', max: 64 }));
    if (!projects.fields.getByName('profileUpdatedBy')) projects.fields.add(new TextField({ name: 'profileUpdatedBy', max: 255 }));
    app.save(projects);

    try {
      app.findCollectionByNameOrId('profile_versions');
      return;
    } catch (_) {
      // missing: create it below
    }
    app.save(
      new Collection({
        type: 'base',
        name: 'profile_versions',
        listRule: '',
        viewRule: '',
        createRule: '',
        updateRule: '',
        deleteRule: '',
        fields: [
          { type: 'text', name: 'uid', required: true, max: 255 },
          { type: 'text', name: 'projectKey', max: 255 },
          { type: 'text', name: 'updatedAt', max: 64 },
          { type: 'json', name: 'data', maxSize: 2000000 },
        ],
        indexes: [
          'CREATE UNIQUE INDEX idx_profile_versions_uid ON profile_versions (uid)',
          'CREATE INDEX idx_profile_versions_project ON profile_versions (projectKey)',
        ],
      }),
    );
  },
  (app) => {
    try {
      app.delete(app.findCollectionByNameOrId('profile_versions'));
    } catch (_) {
      // already gone
    }
    try {
      const projects = app.findCollectionByNameOrId('projects');
      for (const name of ['profile', 'profileUpdatedAt', 'profileUpdatedBy']) projects.fields.removeByName(name);
      app.save(projects);
    } catch (_) {
      // already gone
    }
  },
);
