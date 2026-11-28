-- Allow a full-database restore to preserve existing IDs regardless of table order.
DO $$
DECLARE fk RECORD;
BEGIN
 FOR fk IN SELECT c.conrelid::regclass AS relation, c.conname
 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
 JOIN pg_namespace n ON n.oid=t.relnamespace
 WHERE n.nspname=current_schema() AND c.contype='f' AND NOT c.condeferrable
 AND (t.relname IN ('vendor_contacts','vendor_purchase_orders','vendor_purchase_order_lines','vendor_receipts','vendor_receipt_lines','vendor_purchase_invoices','supplier_inventory_accounts','supplier_stock_movements')
 OR (t.relname='purchase_order_items' AND c.conname='purchase_order_items_stock_item_id_fkey'))
 LOOP
 EXECUTE format('ALTER TABLE %s ALTER CONSTRAINT %I DEFERRABLE INITIALLY DEFERRED',fk.relation,fk.conname);
 END LOOP;
END $$;
