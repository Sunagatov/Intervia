--liquibase formatted sql

--changeset intervia:1
CREATE TABLE workspace (
    owner uuid PRIMARY KEY,
    revision bigint NOT NULL DEFAULT 0,
    preferences jsonb NOT NULL DEFAULT '{}',
    vocabulary jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE catalogue (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX catalogue_name ON catalogue(lower(trim(name)));
CREATE TABLE entry (
    owner uuid NOT NULL REFERENCES workspace,
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('company','application','stage','contact')),
    parent uuid,
    parent_kind text GENERATED ALWAYS AS
        (CASE kind WHEN 'application' THEN 'company' WHEN 'stage' THEN 'application' END) STORED,
    position int NOT NULL,
    fields jsonb NOT NULL,
    catalog_id uuid REFERENCES catalogue,
    PRIMARY KEY (owner,id),
    UNIQUE(owner,id,kind),
    UNIQUE(owner,catalog_id),
    CHECK ((kind IN ('application','stage')) = (parent IS NOT NULL)),
    CHECK (kind='company' OR catalog_id IS NULL),
    CHECK (length(trim(fields->>'name')) > 0 AND jsonb_exists(fields,'name')),
    FOREIGN KEY(owner,parent,parent_kind) REFERENCES entry(owner,id,kind) ON DELETE CASCADE
);
CREATE INDEX entry_order ON entry(owner,parent,position);
CREATE INDEX entry_status ON entry(owner,kind,(fields->>'status'));
CREATE INDEX entry_dates ON entry(owner,(fields->>'date'));
CREATE UNIQUE INDEX personal_company_name ON entry(owner,lower(trim(fields->>'name'))) WHERE kind='company';
CREATE TABLE contact_link (
    owner uuid NOT NULL,
    record_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    contact_kind text NOT NULL DEFAULT 'contact' CHECK (contact_kind='contact'),
    PRIMARY KEY(owner,record_id,contact_id),
    FOREIGN KEY(owner,record_id) REFERENCES entry(owner,id) ON DELETE CASCADE,
    FOREIGN KEY(owner,contact_id,contact_kind) REFERENCES entry(owner,id,kind) ON DELETE CASCADE
);
CREATE TABLE submission (
    owner uuid NOT NULL,
    company_id uuid NOT NULL,
    proposed_name text NOT NULL,
    state text NOT NULL CHECK(state IN ('pending','approved','rejected')),
    reviewed_at timestamptz,
    PRIMARY KEY(owner,company_id),
    FOREIGN KEY(owner,company_id) REFERENCES entry(owner,id) ON DELETE CASCADE
);
CREATE TABLE receipt (
    owner uuid REFERENCES workspace,
    request_id uuid NOT NULL,
    applied_at timestamptz DEFAULT now(),
    PRIMARY KEY(owner,request_id)
);

--changeset intervia:2
-- Empty by design. Invitations never attach existing workspaces by email.
CREATE TABLE tracker_member (
    email text PRIMARY KEY CHECK (email = lower(trim(email))),
    workspace_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    google_subject text UNIQUE,
    access_id uuid UNIQUE DEFAULT gen_random_uuid()
);
ALTER TABLE submission ADD COLUMN review_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid();
CREATE INDEX pending_companies ON submission(owner) WHERE state='pending';

--changeset intervia:3
-- Runtime access is enabled in permissions.psql after deploying the scoped client.
-- The migration owner still owns its tables for backup and recovery.
CREATE INDEX catalogue_logo ON catalogue ((details->>'logoKey'));
CREATE INDEX receipt_expiry ON receipt(owner, applied_at);
CREATE TABLE access_event (
    occurred_at timestamptz NOT NULL DEFAULT now(),
    workspace_id uuid NOT NULL,
    action text NOT NULL
);
CREATE INDEX access_event_time ON access_event(occurred_at);

CREATE POLICY own_workspace ON workspace USING
 (owner = nullif(current_setting('intervia.workspace',true),'')::uuid);
CREATE POLICY own_entries ON entry USING
 (owner = nullif(current_setting('intervia.workspace',true),'')::uuid);
CREATE POLICY own_links ON contact_link USING
 (owner = nullif(current_setting('intervia.workspace',true),'')::uuid);
CREATE POLICY own_receipts ON receipt USING
 (owner = nullif(current_setting('intervia.workspace',true),'')::uuid);
CREATE POLICY own_submissions ON submission USING
 (owner = nullif(current_setting('intervia.workspace',true),'')::uuid);
CREATE POLICY pending_names ON submission FOR SELECT USING
 (current_setting('intervia.moderator',true)='on' AND state='pending'
 AND EXISTS (SELECT FROM tracker_member m WHERE m.workspace_id=owner AND m.access_id IS NOT NULL));
CREATE POLICY shared_names ON catalogue FOR SELECT USING (true);
CREATE POLICY publish_names ON catalogue FOR INSERT WITH CHECK (current_setting('intervia.moderator',true)='on');
CREATE POLICY publish_logos ON catalogue FOR UPDATE USING (current_setting('intervia.moderator',true)='on');
CREATE POLICY member_lookup ON tracker_member FOR SELECT USING
 (current_setting('intervia.moderator',true)='on'
  OR workspace_id=nullif(current_setting('intervia.workspace',true),'')::uuid
  OR email=current_setting('intervia.login_email',true));
CREATE POLICY invite_member ON tracker_member FOR INSERT WITH CHECK (current_setting('intervia.moderator',true)='on');
CREATE POLICY member_updates ON tracker_member FOR UPDATE USING
 (current_setting('intervia.moderator',true)='on' OR email=current_setting('intervia.login_email',true));
CREATE POLICY leave_tracker ON tracker_member FOR DELETE USING
 (workspace_id=nullif(current_setting('intervia.workspace',true),'')::uuid AND access_id IS NOT NULL);

--changeset intervia:4 splitStatements:false
CREATE FUNCTION intervia.record_access_change() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $audit$
DECLARE
  event_name text;
  account uuid;
BEGIN
  IF TG_TABLE_NAME='submission' THEN
    IF NEW.state NOT IN ('approved','rejected') OR OLD.state=NEW.state THEN RETURN NULL; END IF;
    event_name := NEW.state;
    account := NEW.owner;
  ELSIF TG_OP='DELETE' THEN
    account := OLD.workspace_id;
    event_name := 'deleted';
  ELSE
    account := NEW.workspace_id;
    IF TG_OP='INSERT' THEN event_name := 'invited';
    ELSIF NEW.access_id IS DISTINCT FROM OLD.access_id THEN
      event_name := CASE WHEN NEW.access_id IS NULL THEN 'revoked' ELSE 'restored' END;
    ELSIF NEW.google_subject IS DISTINCT FROM OLD.google_subject THEN event_name := 'joined';
    ELSE RETURN NULL;
    END IF;
  END IF;
  INSERT INTO intervia.access_event(workspace_id,action) VALUES(account,event_name);
  RETURN NULL;
END
$audit$;

--changeset intervia:5
REVOKE ALL ON FUNCTION intervia.record_access_change() FROM PUBLIC;
CREATE TRIGGER membership_audit AFTER INSERT OR UPDATE OR DELETE ON tracker_member
  FOR EACH ROW EXECUTE FUNCTION intervia.record_access_change();
CREATE TRIGGER decision_audit AFTER UPDATE OF state ON submission
  FOR EACH ROW EXECUTE FUNCTION intervia.record_access_change();

--changeset intervia:6
-- Resolve a single live grant without giving unscoped queries a directory of members.
CREATE FUNCTION intervia.active_workspace(grant_id uuid, subject_id text) RETURNS uuid
LANGUAGE SQL STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS 'SELECT workspace_id FROM intervia.tracker_member WHERE access_id=grant_id AND google_subject=subject_id';
REVOKE ALL ON FUNCTION intervia.active_workspace(uuid,text) FROM PUBLIC;
