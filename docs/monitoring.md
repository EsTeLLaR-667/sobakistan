# Monitoring

## Endpoints

- `GET /health` -> базовый статус сервиса
- `GET /api/metrics` -> счетчики событий и runtime метрики

Если задан `METRICS_TOKEN`, отправляйте заголовок `x-metrics-token`.

## Основные события

- `create_link` — успешное создание ссылки
- `open_link` — успешное открытие ссылки
- `expired` — ссылка не найдена/просрочена/уже открыта
- `rate_limited` — сработало ограничение частоты
- `invalid_request` — плохой входящий запрос

## Основные SLO для MVP

- API availability: >= 99.5%
- p95 API latency: < 500 ms
- 5xx rate: < 0.5%
