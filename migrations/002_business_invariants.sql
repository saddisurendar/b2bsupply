-- Business invariants are enforced even if a future endpoint omits a validation check.
ALTER TABLE supplier_accounts ADD CONSTRAINT account_role_valid CHECK(role IN ('supplier','customer'));
ALTER TABLE global_items ADD CONSTRAINT item_price_tax_valid CHECK(price>=0 AND tax>=0 AND tax<=100);
ALTER TABLE supplier_item_offers ADD CONSTRAINT offer_amount_valid CHECK(amount>=0);
ALTER TABLE purchase_order_items ADD CONSTRAINT order_line_values_valid CHECK(quantity>=0 AND rate>=0 AND tax_percent>=0 AND tax_percent<=100);
ALTER TABLE goods_received_note_items ADD CONSTRAINT receipt_line_values_valid CHECK(received_quantity>=0 AND received_quantity<=order_quantity AND rate>=0);
ALTER TABLE direct_issue_items ADD CONSTRAINT direct_line_values_valid CHECK(issue_quantity>=0 AND issue_quantity<=order_quantity AND rate>=0);
ALTER TABLE store_indent_items ADD CONSTRAINT indent_line_values_valid CHECK(quantity>0 AND rate>=0);
ALTER TABLE store_issue_items ADD CONSTRAINT issue_quantity_valid CHECK(quantity>=0);
ALTER TABLE supplier_connections ADD CONSTRAINT supplier_connection_status_valid CHECK(status IN ('Pending','Active'));
ALTER TABLE customer_invitations ADD CONSTRAINT customer_invitation_status_valid CHECK(status IN ('Pending','Active'));
CREATE UNIQUE INDEX one_item_per_order ON purchase_order_items(purchase_order_id,item_id);
