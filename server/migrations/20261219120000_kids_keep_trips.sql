-- Kids can change a trip but never delete one, whatever their Trips access says.
CREATE FUNCTION guard_trip_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_scope() = 'member' AND current_member_role() = 'kid'
     AND (TG_OP = 'DELETE' OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) THEN
    RAISE EXCEPTION 'Kids can change trips but not delete them' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER guard_trip_delete BEFORE UPDATE OR DELETE ON trips FOR EACH ROW EXECUTE FUNCTION guard_trip_delete();
