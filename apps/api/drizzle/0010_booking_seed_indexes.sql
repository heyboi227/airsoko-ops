CREATE INDEX "coupons_passenger_idx" ON "coupons" USING btree ("passenger_id");--> statement-breakpoint
CREATE INDEX "ancillary_services_passenger_idx" ON "ancillary_services" USING btree ("passenger_id");
