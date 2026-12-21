-- Who made the contact's last lead status / tag change in UIC: named in the Zoho note ("… by X from UIC Dialer").
ALTER TABLE "contacts" ADD COLUMN "crm_changed_by_id" UUID;
