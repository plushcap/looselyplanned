-- Kids can change a trip but never delete one, whatever their Trips access says.
CREATE FUNCTION guard_trip_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND current_member_role() = 'kid'
     AND (TG_OP = 'DELETE' OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'Kids can change trips but not delete them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER guard_trip_delete BEFORE UPDATE OR DELETE ON trips FOR EACH ROW EXECUTE FUNCTION guard_trip_delete();
