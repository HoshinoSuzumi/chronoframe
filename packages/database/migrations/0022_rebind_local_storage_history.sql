CREATE TEMP TABLE IF NOT EXISTS rebind_0022_targets (
  site_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (site_id, id)
);
--> statement-breakpoint
DELETE FROM rebind_0022_targets;
--> statement-breakpoint
INSERT INTO rebind_0022_targets (site_id, id)
SELECT photos.site_id, photos.id
FROM photos
WHERE photos.storage_connection_id IS NULL
  AND (photos.original_url LIKE '/storage/%' OR photos.thumbnail_url LIKE '/storage/%' OR photos.live_photo_video_url LIKE '/storage/%')
  AND EXISTS (
    SELECT 1
    FROM settings_storage_providers p
    JOIN storage_connection_versions v ON v.connection_id = p.id AND v.site_id = p.site_id
    WHERE p.provider = 'local' AND p.site_id = photos.site_id AND json_extract(v.config, '$.provider') = 'local'
  )
UNION ALL
SELECT photos.site_id, photos.id
FROM photos
WHERE photos.storage_connection_id IS NOT NULL
  AND (photos.original_url LIKE '/storage/%' OR photos.thumbnail_url LIKE '/storage/%' OR photos.live_photo_video_url LIKE '/storage/%')
  AND NOT EXISTS (
    SELECT 1 FROM storage_connection_versions b
    WHERE b.connection_id = photos.storage_connection_id AND b.revision = photos.storage_revision
      AND json_extract(b.config, '$.provider') = 'local'
  )
  AND NOT EXISTS (
    SELECT 1 FROM storage_connection_versions v
    WHERE v.connection_id = photos.storage_connection_id AND v.revision = photos.storage_revision
      AND COALESCE(json_extract(v.config, '$.cdnUrl'), '') <> ''
      AND (
        substr(photos.original_url, 1, length(rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/')) = rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/'
        OR substr(photos.thumbnail_url, 1, length(rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/')) = rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/'
        OR substr(photos.live_photo_video_url, 1, length(rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/')) = rtrim(json_extract(v.config, '$.cdnUrl'), '/') || '/'
      )
  )
  AND EXISTS (
    SELECT 1
    FROM settings_storage_providers p
    JOIN storage_connection_versions v ON v.connection_id = p.id AND v.site_id = p.site_id
    WHERE p.provider = 'local' AND p.site_id = photos.site_id AND json_extract(v.config, '$.provider') = 'local'
  );
--> statement-breakpoint
WITH local_target(site_id, connection_id) AS (
  SELECT p.site_id, MIN(p.id)
  FROM settings_storage_providers p
  WHERE p.provider = 'local'
  GROUP BY p.site_id
),
local_version(site_id, connection_id, revision) AS (
  SELECT lt.site_id, lt.connection_id, MIN(v.revision)
  FROM local_target lt
  JOIN storage_connection_versions v
    ON v.connection_id = lt.connection_id AND v.site_id = lt.site_id
  WHERE json_extract(v.config, '$.provider') = 'local'
  GROUP BY lt.site_id, lt.connection_id
)
UPDATE photos
SET storage_connection_id = (SELECT lv.connection_id FROM local_version lv WHERE lv.site_id = photos.site_id),
    storage_revision = (SELECT lv.revision FROM local_version lv WHERE lv.site_id = photos.site_id)
WHERE EXISTS (SELECT 1 FROM rebind_0022_targets t WHERE t.site_id = photos.site_id AND t.id = photos.id);
--> statement-breakpoint
UPDATE pipeline_queue
SET storage_connection_id = (SELECT p.storage_connection_id FROM photos p WHERE p.site_id = pipeline_queue.site_id AND p.id = pipeline_queue.resource_id),
    storage_revision = (SELECT p.storage_revision FROM photos p WHERE p.site_id = pipeline_queue.site_id AND p.id = pipeline_queue.resource_id),
    source_version = (SELECT p.source_version FROM photos p WHERE p.site_id = pipeline_queue.site_id AND p.id = pipeline_queue.resource_id)
WHERE pipeline_queue.status = 'pending'
  AND EXISTS (SELECT 1 FROM rebind_0022_targets t WHERE t.site_id = pipeline_queue.site_id AND t.id = pipeline_queue.resource_id);
--> statement-breakpoint
DROP TABLE IF EXISTS rebind_0022_targets
