#!/bin/bash
# The backend logs every failed reconnect as an error; Connection.kt follows those in its log file
# and reports only an outage that lasts, so they stay off stderr. The health check runs unfiltered:
# its filter would be left behind as a zombie.
if [ "$1" != "--healthcheck" ]; then
  exec 2> >(exec grep --line-buffered -avE 'rustpush::aps.*(failed to connect|Send timed out, forcing reload|Failed to read message from APS|Failed to write to socket)' >&2)
fi
exec java -Djna.library.path=/opt/openbubbles/lib -Djava.library.path=/opt/openbubbles/lib -Djna.tmpdir=/tmp \
  -cp "/opt/openbubbles/engine.jar:$(ls /opt/openbubbles/lib/*.jar | tr '\n' ':')" io.github.azoff.imessage.engine.EngineKt "$@"
