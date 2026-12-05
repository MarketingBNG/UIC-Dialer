-- The first Departments migration made every manager with a team a Head. Keep exactly one Head per department
-- (the earliest-created one); the others stay managers of the same department.
UPDATE "users" u
SET "is_head" = false
WHERE u."is_head" = true
  AND EXISTS (
    SELECT 1 FROM "users" o
    WHERE o."is_head" = true
      AND o."team" = u."team"
      AND (o."created_at" < u."created_at" OR (o."created_at" = u."created_at" AND o."id" < u."id"))
  );
