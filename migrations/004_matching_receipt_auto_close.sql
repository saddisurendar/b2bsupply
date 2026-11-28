ALTER TABLE invoice_confirmations DROP CONSTRAINT invoice_confirmations_status_check;
ALTER TABLE invoice_confirmations ADD CONSTRAINT invoice_confirmations_status_check CHECK(status IN ('Awaiting Supplier Confirmation','Awaiting Remaining Invoices','Closed'));
