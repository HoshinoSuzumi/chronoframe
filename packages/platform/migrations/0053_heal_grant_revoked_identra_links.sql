-- Heal Identra identity links erroneously marked `revoked` by the previous
-- `grant.revoked` webhook handler. `grant.revoked` revokes active sessions and
-- records a grant-revocation fence without revoking the identity link, so users
-- who re-authorize on Identra can sign in again. Permanently deleted accounts
-- (`user.deleted` / `user.deletion_requested`) remain revoked.

UPDATE identra_identity_links
SET status = 'active'
WHERE status = 'revoked'
  AND EXISTS (
    SELECT 1
    FROM identra_processed_events g
    WHERE g.event_type = 'fence:grant'
      AND g.issuer = identra_identity_links.issuer
      AND (
        g.event_id = 'fence:grant:'
          || replace(replace(replace(identra_identity_links.issuer, '%', '%25'), ':', '%3A'), '/', '%2F')
          || ':'
          || replace(replace(replace(identra_identity_links.subject, '%', '%25'), ':', '%3A'), '/', '%2F')
        OR g.event_id = 'fence:grant:' || identra_identity_links.issuer || ':' || identra_identity_links.subject
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM identra_processed_events d
    WHERE d.issuer = identra_identity_links.issuer
      AND d.event_type IN ('user.deleted', 'user.deletion_requested')
      AND (
        d.processed_at = identra_identity_links.updated_at
        OR EXISTS (
          SELECT 1
          FROM identra_processed_events v
          WHERE v.issuer = identra_identity_links.issuer
            AND (
              v.event_id = 'fence:sub_ver:'
                || replace(replace(replace(identra_identity_links.issuer, '%', '%25'), ':', '%3A'), '/', '%2F')
                || ':'
                || replace(replace(replace(identra_identity_links.subject, '%', '%25'), ':', '%3A'), '/', '%2F')
              OR v.event_id = 'fence:sub_ver:' || identra_identity_links.issuer || ':' || identra_identity_links.subject
            )
            AND v.processed_at >= d.processed_at
        )
      )
  );
