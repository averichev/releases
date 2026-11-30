# Административное API каталога

Базовый путь — `/api/v1/admin/applications`. Все запросы требуют действующую session cookie. Чтение доступно admin/operator; изменения — только admin, с точным `Origin`, `X-Veruna-Request: 1` и `X-CSRF-Token` из login/me. Авторизация и управление пользователями описаны в [README](../README.md#http-api-этапа-2).

| Метод | Путь относительно базового | Результат |
| --- | --- | --- |
| GET | пустой | 200, `{items,total,page,per_page}` |
| POST | пустой | 201, Application DTO |
| GET | `/{id}` | 200, Application DTO |
| GET | `/{id}/download-history?month=YYYY-MM` | 200, общий итог и дневные скачивания приложения |
| PATCH | `/{id}` | 200, Application DTO |
| POST | `/{id}/archive` | 200, архивный Application DTO |
| POST | `/{id}/restore` | 200, активный Application DTO |
| GET / HEAD | `/{id}/icon` | 200, нормализованный PNG; 404 без иконки |
| POST | `/{id}/icon` | 200, Application DTO с новым icon_url |
| DELETE | `/{id}/icon` | 200, Application DTO с icon_url = null |
| GET | `/{id}/integrations/standalone` | 200, `{application_id,product_id,public_key,key_id}`; operator/admin |
| PUT | `/{id}/integrations/standalone` | 204; `{product_id?: string|null, public_key?: string|null}`; admin + CSRF |
| PUT | `/{id}/releases/{release}/artifacts/{artifact}/standalone` | 200, Artifact DTO; `{signed_metadata: string|null}`; только черновик, admin + CSRF |

Standalone GET сохраняет `application_id` как внутренний UUID записи и добавляет `product_id_locked` и `public_key_locked`. Флаги читаются с настройками в одном snapshot: UUID закрепляется навсегда после первой подписи, ключ — пока есть подписанные файлы в любом релизе, включая черновики. Это подсказки интерфейсу; PUT по-прежнему повторно проверяет действующую сессию и инварианты в write-транзакции. Nullable `product_id` — отдельный постоянный UUID издателя, используемый в поле `application_id` JWS v1. Сервер не назначает его при создании приложения. PUT различает отсутствие поля (оставить прежнее), `null` (очистить) и строку (задать); `{}` ничего не меняет. `product_id` и `public_key` можно менять вместе; ошибка любого поля откатывает весь запрос. Старые запросы только с `public_key` совместимы. UUID принимается только в канонической строчной форме с дефисами; неверный — 422 `invalid_standalone`, неверный JSON/тип — 400. Занятый UUID или изменение закреплённого — 409 `standalone_product_conflict`; ключевой конфликт сохраняет 409 `standalone_key_conflict`.

Настройки меняются под BEGIN IMMEDIATE с повторной проверкой живой admin-сессии; пропущенные значения читаются под той же блокировкой. Первая подпись закрепляет `product_id` навсегда, включая черновики и их последующее удаление. На другом сервере тот же UUID допустим. Без `product_id` подписанный upload/назначение отклоняется, обычные неподписанные upload/publish/download продолжают работать. Старые подписанные приложения автоматически сохраняют прежний UUID как `product_id` при миграции 0011; неподписанные получают null.

`id` — постоянный UUID. Физическое удаление приложений отсутствует; DELETE `/{id}` возвращает 405.

Multipart загрузка артефакта также принимает файл `standalone_signature` (`.jws`, максимум 4096 байт), проверяемый до фиксации. Наличие подписи явно назначает installer для standalone-обновлений. Artifact DTO дополнен `standalone_signature_present`; роль и прежний `signature_present` для Tauri не меняются. Опубликованный релиз можно дополнить подписанным файлом другой платформы в одной загрузке. Формат JWS, ограничения ключа и примеры: [standalone](integrations/standalone.md).

При загрузке и назначении `.jws` код `422 invalid_standalone` сохраняется, а `error.details.reason` уточняет причину: `configuration_missing` (нет UUID продукта и ключа), `product_id_missing`, `public_key_missing`, `invalid_public_key`, `incompatible_artifact`, `invalid_jws`, `invalid_header`, `invalid_algorithm`, `invalid_media_type`, `key_id_mismatch`, `invalid_signature`, `invalid_metadata` или `metadata_mismatch`. Для первого несовпавшего подписанного поля сервер возвращает `field`, `expected` и `actual` как строки, например:

```json
{"error":{"code":"invalid_standalone","message":"Standalone verification failed","details":{"reason":"metadata_mismatch","field":"version","expected":"0.7.2","actual":"0.7.1"}}}
```

Поля: `schema_version`, `application_id` (UUID продукта), `version`, `os`, `arch`, `size_bytes`, `sha256`. Значения сравниваются только после проверки Ed25519; при ошибке подписи сервер не выдаёт содержимое payload. Значение `actual` заменяется на `null`, если оно длиннее 201 байта или содержит непечатные/не-ASCII символы. Ключи, исходный JWS и внутренние ошибки в диагностику не включаются; публичный updater по-прежнему возвращает общее `standalone_unavailable` при повреждённом опубликованном обновлении. Старые ответы без `details` поддерживаются панелью.

## Список

| Query | Допустимые значения | По умолчанию |
| --- | --- | --- |
| `page` | целое от 1 | 1 |
| `per_page` | целое 1–100 | 24 |
| `search` | до 120 Unicode-символов, буквальная подстрока названия/slug без учёта регистра, включая кириллицу | пусто |
| `status` | active, archived, all | active |
| `visibility` | private, public, all | all |
| `sort` | name, created_at, updated_at | updated_at |
| `order` | asc, desc | desc |

Пример: `GET /api/v1/admin/applications?status=all&visibility=public&search=crm&sort=name&order=asc&page=1&per_page=24`. Одинаковые ключи сортировки разрешаются через UUID; count и items берутся из одного snapshot. Страница вне диапазона содержит пустой items с реальным total. Неизвестные параметры и неверные значения — 400.

## Создание и изменение

POST принимает JSON:

```json
{"name":"Просто CRM","slug":"prosto-crm","description":"Система для команды","visibility":"private"}
```

Обязательны name и slug. Description по умолчанию пустое, visibility — private, status всегда active. Name после trim содержит 1–120 Unicode-символов без управляющих символов. Description после trim — до 2000 символов; переводы строк и табуляция допустимы. Slug — 1–64 символа a-z, 0-9 и дефис внутри; регистр не нормализуется молча. Зарезервированы api, admin, assets, auth, login, logout, static, health, activate, favicon, index. Уникальность распространяется и на архив.

PATCH принимает непустое подмножество name, description, visibility. `id`, `slug`, `status`, `icon_key`, даты, неизвестные поля и явный null запрещены. Даже передача прежнего slug — 400. Статус меняется только через archive/restore. Публичность при этом сохраняется. Повторные archive/restore и удаление уже отсутствующей иконки безопасны. Лимит JSON каталога — 32 KiB; остальные identity endpoints сохраняют предел 8 KiB.

## DTO

Application DTO содержит `id`, `slug`, `name`, `description`, `visibility`, `status`, `created_at`, `updated_at`, `icon_url`, `download_count`. Даты — Unix seconds UTC. `icon_url` — null либо путь от корня `/api/v1/admin/applications/{id}/icon?v={opaque-version}`. Путь хранения и внутренний icon_key не входят в DTO. Публичность private/public и статус active/archived — независимые свойства.

`download_count` — целое неотрицательное число начатых публичных скачиваний; присутствует также в административных Release DTO и Artifact DTO, включая списки. Итог версии — сумма всех её артефактов, итог приложения — сумма всех версий независимо от фильтров и пагинации. Чтение доступно admin/operator под существующей session-защитой; публичные DTO и манифесты не включают статистику. Правила учёта и ограничения: [скачивания](public-distribution.md#счётчики-скачиваний).

### История скачиваний приложения

`GET /api/v1/admin/applications/{id}/download-history` по умолчанию возвращает текущий месяц UTC. Параметр `month` выбирает календарный месяц в формате `YYYY-MM`. Доступ есть у admin и operator, в том числе для архивных приложений.

Ответ содержит `total` за всё время, даты `tracking_since` и `today` в формате `YYYY-MM-DD`, а также массив `days` с полями `date` и `download_count`. Дни идут по возрастанию от начала учёта в пределах запрошенного месяца до сегодняшней даты включительно. Дни без скачиваний имеют значение 0. Для месяца вне периода наблюдения массив пуст. Неверный формат месяца даёт 400, неизвестное приложение — 404.

## Иконки

POST `/{id}/icon` принимает **сырое тело файла**, без multipart и без JSON/base64. Поддерживаются SVG, PNG, JPEG и WebP; сервер определяет формат по реальному содержимому независимо от Content-Type. Исходное имя не передаётся и не используется. Максимум 2 МиБ (2097152 байта); у растровых изображений ширина и высота 1–1024 пикселя. GIF, повреждённые изображения и превышение лимитов — 400 invalid_icon. При ошибке прежняя иконка остаётся действующей. Сервер декодирует растровое изображение и сохраняет PNG, у анимации — первый кадр. SVG требует корневой элемент `svg` в пространстве имён `http://www.w3.org/2000/svg`; DTD, вложенность больше 64, более 200 атрибутов на элемент или 100000 событий XML отклоняются. SVG очищается через `svg-hush` и сохраняется векторным; скрипты, обработчики событий, встроенный HTML и инструкции обработки удаляются. Встроенные PNG/JPEG/GIF data URL разрешены, сетевые ресурсы блокируются CSP. GET/HEAD иконки возвращают `image/png` либо `image/svg+xml`, `nosniff`, `no-store` и CSP с sandbox, запретом скриптов и сетевых ресурсов.

Административный GET/HEAD иконки защищён той же сессией и доступен оператору. Публичный `/api/v1/public/applications/{slug}/icon` проверяет active/public. Все API-ответы, включая изображение, имеют Cache-Control: no-store; замена создаёт новый version URL. Произвольный путь или ключ хранения не принимается. Иконки не публикуются через static assets.

## Ошибки

Общий envelope: `{"error":{"code":"…","message":"…"}}`. Внутренние причины и пути клиенту не передаются.

| HTTP | Код | Причина |
| --- | --- | --- |
| 400 | invalid_application | поля, JSON или query не прошли валидацию |
| 400 | invalid_icon | формат, содержимое, размер или пиксели иконки |
| 400 | invalid_request | некорректное кодирование параметра пути |
| 401 | unauthorized | отсутствующая, отозванная или истёкшая сессия; заблокированный пользователь |
| 403 | forbidden | нет роли admin для изменения либо не пройдена защита Origin/header/CSRF |
| 404 | not_found | отсутствующий UUID приложения или иконка |
| 405 | method_not_allowed | неподдерживаемый метод |
| 409 | slug_exists | slug занят, включая архив или конкурентное создание |
| 500 | internal_error | внутренняя ошибка |

Публичных страниц, скачиваний, манифестов, API релизов и прав на отдельные приложения на этапе 3 нет.

## Загрузка в существующий релиз

`POST /api/v1/admin/applications/{id}/releases/{releaseId}/artifacts` доступен admin для draft/published с прежними session/Origin/CSRF-проверками. Multipart: target, необязательные file_type/distribution_role до file, необязательный файловый part signature (.sig, до 16 КиБ) до или после file. Отсутствующая distribution_role означает installer. Детали и curl: [загрузка файлов](releases.md#административный-api).

Уникальны target/format/role внутри релиза, updater допускается один на target независимо от формата. Конфликт загрузки или редактирования роли draft — 409 artifact_exists. Published updater без подписи в том же запросе — 422 updater_signature_required; некорректная подпись/совместимость — 422 invalid_updater. Несколько форматов установщика разрешены; неоднозначность проверяется при скачивании. Все ошибки сохраняют прежние записи, revision и публикацию.

Успех: 201 Artifact DTO, атомарно увеличенный release.revision. Первоначальный published_at, updated_at, версия и история не меняются. Изменение/удаление старых published артефактов, включая подпись и роль, остаётся 409 release_locked. Повторная загрузка не заменяет прежний UUID.

## Публикации, манифесты и распространение

База `/api/v1/admin/applications/{id}`. Живая сессия обязательна; все mutations требуют Origin/custom-header/CSRF. Публикация, изменение ролей и подписей требуют admin и повторной проверки сессии в транзакции. Оператор читает историю, ссылки распространения и Tauri preview. Preview универсального манифеста требует admin.

| Метод | Суффикс | Тело / результат |
| --- | --- | --- |
| POST | `/releases/{release}/validate-publication` | `{}` → `{release_revision,validation}` |
| POST | `/releases/{release}/publish` | `{expected_release_revision}` → Release DTO |
| GET | `/publication-history?limit=50&before={id}` | массив фактов публикации, limit 1–100 |
| GET | `/manifests/preview?limit=20` | манифест schema_version=2, limit 1–100 |
| POST | `/updater/tauri/preview` | `{target,current_version}` → TauriPreview |
| PUT | `/releases/{release}/artifacts/{artifact}/updater` | `{distribution_role:"installer" или "updater"}` → Artifact DTO |
| PUT | `/releases/{release}/artifacts/{artifact}/signature` | содержимое `.sig`, до 16384 байт → Artifact DTO |
| DELETE | `/releases/{release}/artifacts/{artifact}/signature` | очистить подпись черновика |
| GET | `/distribution` | public_available, application_url, latest_url, manifest_url, tauri_url, downloads |
| GET | `/distribution/releases/{release}` | public_available, files с постоянными URL, warnings |

Validation: state=ready|warnings|errors, warnings/errors с code,artifact_id,message. Для публикации используйте revision из проверки. Сервер заново проверяет файлы и snapshot; конфликт — 409 publication_conflict, ошибки готовности — 422 publication_blocked с validation. Завершённый повтор идемпотентен. Установленный published защищён от редактирования/удаления; разрешено добавление новых неизменяемых файлов.

History DTO: id,application_id,release_id,version,user_id,username,created_at; id DESC, cursor before исключительный. `downloads[]`: target,version,formats,url,format_urls[{format,url}]. URL платформы при нескольких форматах требует уточнения format. Private/archived показывают ссылки с public_available=false, private preview не включает download_url.

TauriPreview: state,reason,message,selected_version,artifact_id,artifact_filename,signature_present,public_downloads_available,response. `available` содержит реальный Tauri JSON, `no_update` объясняет отсутствие новой версии/пакета, `blocked` — ошибку файла/подписи/публичности. Алгоритм тот же, что у публичного endpoint; этот диагностический API не предназначен для production-клиента.

Подпись/роль меняются только у draft; published — 409 release_locked. Неверная структура `.sig`/совместимость — 422 invalid_updater, слишком большое тело — 413. Серверная проверка envelope не заменяет криптографическую проверку подписи клиентом. Все ответы admin — no-store; неизвестные поля/query — 400, session/role/CSRF — 401/403, чужие UUID — 404. [Публичное API](public-distribution.md), [правила публикации](release-management.md).

## Настройка Tauri-интеграции

Описание GET/PUT `/applications/{id}/integrations/tauri`, явного POST `/readiness`, полей, прав и примеров: [Tauri — административный API](integrations/tauri.md#статусы-и-административный-api). Префикс `/api/v1/admin` и session/CSRF сохраняются. Оператор может читать настройки и вызывать read-only preview; изменение публичного ключа требует admin с повторной проверкой сессии в транзакции. Публичные ключи не секретны; приватные ключи и пароли не принимаются.

## Публикация из CLI

Управление токенами приложения, Bearer endpoint и ответы истории с авторами описаны в [CLI publication](cli-publication.md). Admin endpoints для токенов требуют admin-session, Origin/custom header/CSRF и повторной авторизации в транзакции. Публичный POST публикации принимает только Bearer; он не открывает административные сценарии.
