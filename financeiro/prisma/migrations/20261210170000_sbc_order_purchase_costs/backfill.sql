WITH purchases AS (
  SELECT orders.id, orders."updatedAt", COALESCE(history.first_purchase, (
    orders."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo'
  )::date) AS purchase_day,
  orders."costRecognizedAt" IS NULL
    AND orders."totalPrice" > 0
    AND NOT COALESCE(history.was_removed, false) AS should_recognize
  FROM "Order" AS orders
  LEFT JOIN LATERAL (
    SELECT min((
      audit."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo'
    )::date) FILTER (
      WHERE audit.field = 'status' AND audit."newValue" = 'Pedido'
        AND audit."oldValue" IS DISTINCT FROM 'Pedido'
        AND audit.action IN ('alteracao_direta', 'alteracao_aprovada')
    ) AS first_purchase,
    bool_or(audit.action = 'reconhecimento_custo_removido') AS was_removed
    FROM "OrderAuditLog" AS audit
    WHERE audit."orderId" = orders.id
  ) AS history ON true
  WHERE orders.unit = 'SBC' AND orders.status IN ('Pedido', 'Entregue')
    AND orders."purchasedAt" IS NULL
), updated AS (
  UPDATE "Order" AS orders
  SET "purchasedAt" = purchases.purchase_day,
      "costRecognizedAt" = CASE
        WHEN purchases.should_recognize THEN purchases.purchase_day
        ELSE orders."costRecognizedAt"
      END,
      "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  FROM purchases
  WHERE orders.id = purchases.id AND orders.unit = 'SBC' AND orders."purchasedAt" IS NULL
    AND orders.status IN ('Pedido', 'Entregue') AND orders."updatedAt" = purchases."updatedAt"
    AND purchases.purchase_day >= DATE '2026-12-01' AND purchases.purchase_day < DATE '2027-01-01'
  RETURNING orders.id, orders."productName", orders."batchNumber", orders.unit,
    purchases.should_recognize, orders."costRecognizedAt"
)
INSERT INTO "OrderAuditLog" (
  id, "orderId", action, field, "newValue", reason, "actorName", "productName", "batchNumber", unit
)
SELECT gen_random_uuid()::text, id, 'custo_reconhecido', 'costRecognizedAt', "costRecognizedAt"::text,
  'Inclusão automática dos pedidos de dezembro em SBC', 'Sistema', "productName", "batchNumber", unit
FROM updated
WHERE should_recognize;
