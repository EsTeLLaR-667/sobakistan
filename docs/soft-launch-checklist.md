# Soft Launch Checklist

## Перед релизом

- Проверить HTTPS и корректные security headers
- Включить `REDIS_URL` в production
- Включить `METRICS_TOKEN` для защиты `/api/metrics`
- Прогнать `npm run smoke`
- Прогнать `npm run loadtest`

## День запуска

- Запуск на 10-20% трафика
- Мониторинг каждые 30 минут:
  - `create_link` / `open_link` / `expired`
  - доля 4xx и 5xx
  - p95 ответа API
- Проверить 3 пользовательских сценария вручную с мобильного

## Критерии rollback

- 5xx > 1% в течение 10 минут
- p95 API > 800 мс стабильно 15 минут
- падение `open_link/create_link` ниже 0.6

## После 24 часов

- Сравнить воронку `create_link -> open_link`
- Разобрать топ ошибок
- При стабильности увеличить трафик до 100%
