#!/bin/bash
# Файл: /opt/wg-watch/src/manager/build.sh
# Скрипт сборки и установки wg-watch-manager: gofmt, go vet, go build.
set -e

COMPONENT="wg-watch-manager"
OUTPUT="/opt/wg-watch/bin/wg-watch-manager"
DIR="/opt/wg-watch/src/manager"

# Проверяем, что критичные переменные заданы (иначе скрипт падает сразу).
: "${OUTPUT:?Ошибка: OUTPUT не задан}"
: "${DIR:?Ошибка: DIR не задан}"

# При любой ошибке печатаем понятное сообщение и выходим с кодом 1.
trap 'echo "" >&2; echo "ОШИБКА: сборка ${COMPONENT} не удалась (шаг на строке ${LINENO})." >&2; exit 1' ERR

echo "=========================================="
echo "  Сборка ${COMPONENT}"
echo "=========================================="

# Подтверждение, по умолчанию — продолжать.
read -r -p "Вы хотите собрать и установить ${COMPONENT}? (Y/n) " answer
case "${answer:0:1}" in
    n|N)
        echo "Отменено."
        exit 0
        ;;
    y|Y|"")
        echo "Начинаем сборку..."
        ;;
    *)
        echo "Неверный ввод. Пожалуйста, введите Y или n." >&2
        exit 1
        ;;
esac

cd "${DIR}"

# 1. Проверка форматирования (gofmt возвращает 0 даже для неотформатированных
# файлов, поэтому проверяем вывод, а не код возврата).
echo "-> 1. Проверка форматирования (gofmt)..."
UNFORMATTED="$(gofmt -l .)"
if [[ -n "${UNFORMATTED}" ]]; then
    echo "ОШИБКА: файлы не отформатированы:" >&2
    echo "${UNFORMATTED}" >&2
    exit 1
fi

# 2. Статический анализ.
echo "-> 2. Статический анализ (go vet)..."
go vet ./...

# 3. Компиляция статического бинарника с обрезанными символами.
echo "-> 3. Компиляция..."
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${OUTPUT}" .

# 4. Устанавливаем владельца и права на бинарник.
echo "-> 4. Установка прав..."
chown root:root "${OUTPUT}"
chmod 0750 "${OUTPUT}"

echo "Готово! ${COMPONENT} собран."
exit 0
