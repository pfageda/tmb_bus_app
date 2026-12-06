const ROUTE_SOURCE = "bus-route";
const STOPS_SOURCE = "bus-stops";
const POSITION_SOURCE = "driver-position";
const METERS_PER_DEGREE = 111320;
const map = new maplibregl.Map({
  container: "map",
  style: "https://demotiles.maplibre.org/style.json",
  center: [2.1734, 41.3851],
  zoom: 12
});

const turnArrow = document.getElementById("turn-arrow");
const turnDistance = document.getElementById("turn-distance");
const turnInstruction = document.getElementById("turn-instruction");
const routeStatus = document.getElementById("route-status");

let routeShape = [];
let routeDistances = [];
let routeTurns = [];
let currentProgress = 0;
let lastAnnouncedTurn = -1;
let lastGpsPosition = null;
let lastGpsUpdate = 0;
let lastGpsTimestamp = 0;
let isSimulating = false;
let simulatedProgress = 0;

function haversineDistance(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(b[0] - a[0]);
  const longitudeDifference = radians(b[1] - a[1]);
  const startLatitude = radians(a[0]);
  const endLatitude = radians(b[0]);
  const haversine = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(startLatitude) * Math.cos(endLatitude) * Math.sin(longitudeDifference / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function buildRouteDistances(shape) {
  const distances = [0];
  for (let index = 1; index < shape.length; index += 1) {
    distances.push(distances[index - 1] + haversineDistance(shape[index - 1], shape[index]));
  }
  return distances;
}

function snapToRoute(lat, lng, shape) {
  if (!Array.isArray(shape) || shape.length === 0) return null;
  if (shape.length === 1) {
    return {
      lat: shape[0][0],
      lng: shape[0][1],
      segmentIndex: 0,
      distAccum: 0,
      distance: haversineDistance([lat, lng], shape[0])
    };
  }

  const distances = buildRouteDistances(shape);
  let closest = null;

  for (let index = 0; index < shape.length - 1; index += 1) {
    const start = shape[index];
    const end = shape[index + 1];
    const middleLatitude = (start[0] + end[0] + lat) / 3 * Math.PI / 180;
    const scaleX = METERS_PER_DEGREE * Math.cos(middleLatitude);
    const scaleY = METERS_PER_DEGREE;
    const startX = start[1] * scaleX;
    const startY = start[0] * scaleY;
    const segmentX = (end[1] - start[1]) * scaleX;
    const segmentY = (end[0] - start[0]) * scaleY;
    const positionX = lng * scaleX - startX;
    const positionY = lat * scaleY - startY;
    const segmentLengthSquared = segmentX ** 2 + segmentY ** 2;
    const fraction = segmentLengthSquared === 0 ? 0 : Math.max(0, Math.min(1,
      (positionX * segmentX + positionY * segmentY) / segmentLengthSquared));
    const snappedPoint = [
      start[0] + (end[0] - start[0]) * fraction,
      start[1] + (end[1] - start[1]) * fraction
    ];
    const distance = haversineDistance([lat, lng], snappedPoint);

    if (!closest || distance < closest.distance) {
      closest = {
        lat: snappedPoint[0],
        lng: snappedPoint[1],
        segmentIndex: index,
        distAccum: distances[index] + haversineDistance(start, snappedPoint),
        distance
      };
    }
  }

  return closest;
}

function normalizeAngle(angle) {
  return ((angle + 540) % 360) - 180;
}

function bearingBetween(start, end) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const startLatitude = radians(start[0]);
  const endLatitude = radians(end[0]);
  const longitudeDifference = radians(end[1] - start[1]);
  const y = Math.sin(longitudeDifference) * Math.cos(endLatitude);
  const x = Math.cos(startLatitude) * Math.sin(endLatitude)
    - Math.sin(startLatitude) * Math.cos(endLatitude) * Math.cos(longitudeDifference);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function computeTurns(shape) {
  if (!Array.isArray(shape) || shape.length < 3) return [];
  const distances = buildRouteDistances(shape);
  const turns = [];

  for (let index = 1; index < shape.length - 1; index += 1) {
    const incoming = bearingBetween(shape[index - 1], shape[index]);
    const outgoing = bearingBetween(shape[index], shape[index + 1]);
    const angle = normalizeAngle(outgoing - incoming);
    if (Math.abs(angle) <= 30) continue;

    turns.push({
      distAccum: distances[index],
      angle,
      type: angle > 0 ? "right" : "left"
    });
  }

  const groupedTurns = [];
  for (let index = 0; index < turns.length;) {
    let totalAngle = turns[index].angle;
    let lastIndex = index;
    for (let nextIndex = index + 1; nextIndex < turns.length; nextIndex += 1) {
      const next = turns[nextIndex];
      if (next.distAccum - turns[index].distAccum > 100
        || Math.sign(next.angle) !== Math.sign(turns[index].angle)) break;
      totalAngle += next.angle;
      lastIndex = nextIndex;
    }
    if (lastIndex - index >= 2 && Math.abs(totalAngle) >= 240) {
      groupedTurns.push({ ...turns[index], angle: totalAngle, type: "roundabout" });
      index = lastIndex + 1;
    } else {
      groupedTurns.push(turns[index]);
      index += 1;
    }
  }

  return groupedTurns;
}

function routeFeature(shape) {
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: shape.map(([lat, lng]) => [lng, lat])
    }
  };
}

function stopFeature(stop) {
  const latitude = Array.isArray(stop) ? stop[0] : stop?.lat;
  const longitude = Array.isArray(stop) ? stop[1] : stop?.lng;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: [longitude, latitude] }
  };
}

function setDriverPosition(lat, lng, bearing, progress) {
  currentProgress = progress;
  map.getSource(POSITION_SOURCE).setData({
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: [lng, lat] }
  });
  map.easeTo({
    center: [lng, lat],
    bearing,
    duration: 800
  });
  updateTurnOverlay();
}

function bearingAtSegment(index) {
  const segmentIndex = Math.max(0, Math.min(index, routeShape.length - 2));
  return bearingBetween(routeShape[segmentIndex], routeShape[segmentIndex + 1]);
}

function updateTurnOverlay() {
  const turnIndex = routeTurns.findIndex((turn) => turn.distAccum > currentProgress + 5);
  if (turnIndex === -1) {
    turnArrow.textContent = "▲";
    turnDistance.textContent = "Ruta completada";
    turnInstruction.textContent = "";
    return;
  }

  const turn = routeTurns[turnIndex];
  const remaining = Math.max(0, Math.round(turn.distAccum - currentProgress));
  const instructions = {
    left: { arrow: "◀", text: "Gira a l’esquerra" },
    right: { arrow: "▶", text: "Gira a la dreta" },
    straight: { arrow: "▲", text: "Segueix recte" },
    roundabout: { arrow: "↻", text: "Entra a la rotonda" }
  };
  const instruction = instructions[turn.type] || instructions.straight;
  turnArrow.textContent = instruction.arrow;
  turnDistance.textContent = `En ${remaining} m`;
  turnInstruction.textContent = instruction.text;

  if (remaining <= 150 && lastAnnouncedTurn !== turnIndex) {
    lastAnnouncedTurn = turnIndex;
    if ("speechSynthesis" in window && "SpeechSynthesisUtterance" in window) {
      const announcement = new SpeechSynthesisUtterance(
        `A 150 metres, ${instruction.text.toLowerCase()}`
      );
      announcement.lang = "ca-ES";
      window.speechSynthesis.speak(announcement);
    }
  }
}

function usePosition(position) {
  const snapped = snapToRoute(
    position.coords.latitude,
    position.coords.longitude,
    routeShape
  );
  if (!snapped) return;
  setDriverPosition(
    snapped.lat,
    snapped.lng,
    bearingAtSegment(snapped.segmentIndex),
    snapped.distAccum
  );
  routeStatus.textContent = isSimulating ? "Simulador actiu · 20 km/h" : "GPS actiu";
}

function positionAtDistance(distance) {
  const segmentIndex = routeDistances.findIndex((segmentEnd) => segmentEnd >= distance);
  const index = Math.max(0, segmentIndex === -1 ? routeShape.length - 2 : segmentIndex - 1);
  const segmentLength = routeDistances[index + 1] - routeDistances[index];
  const fraction = segmentLength === 0 ? 0 : Math.max(0, Math.min(1,
    (distance - routeDistances[index]) / segmentLength));
  return {
    lat: routeShape[index][0] + (routeShape[index + 1][0] - routeShape[index][0]) * fraction,
    lng: routeShape[index][1] + (routeShape[index + 1][1] - routeShape[index][1]) * fraction,
    segmentIndex: index
  };
}

async function loadRoute() {
  const response = await fetch("./data/shapes.json");
  if (!response.ok) throw new Error(`No s’ha pogut carregar la ruta (${response.status})`);
  const data = await response.json();
  if (!Array.isArray(data.shape) || data.shape.length < 2
    || data.shape.some((point) => !Array.isArray(point) || point.length < 2
      || !Number.isFinite(point[0]) || !Number.isFinite(point[1]))) {
    throw new Error("data/shapes.json ha de contenir una shape amb punts [lat, lng]");
  }

  routeShape = data.shape;
  routeDistances = buildRouteDistances(routeShape);
  routeTurns = computeTurns(routeShape);
  map.addSource(ROUTE_SOURCE, { type: "geojson", data: routeFeature(routeShape) });
  map.addLayer({
    id: ROUTE_SOURCE,
    type: "line",
    source: ROUTE_SOURCE,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ef4444", "line-width": 5 }
  });
  map.addSource(STOPS_SOURCE, {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: Array.isArray(data.stops) ? data.stops.map(stopFeature).filter(Boolean) : []
    }
  });
  map.addLayer({
    id: STOPS_SOURCE,
    type: "circle",
    source: STOPS_SOURCE,
    paint: {
      "circle-radius": 4,
      "circle-color": "#f8fafc",
      "circle-stroke-color": "#334155",
      "circle-stroke-width": 1.5
    }
  });
  map.addSource(POSITION_SOURCE, {
    type: "geojson",
    data: {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [routeShape[0][1], routeShape[0][0]] }
    }
  });
  map.addLayer({
    id: POSITION_SOURCE,
    type: "circle",
    source: POSITION_SOURCE,
    paint: {
      "circle-radius": 8,
      "circle-color": "#2563eb",
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2
    }
  });
  const bounds = routeShape.reduce((result, point) => ({
    west: Math.min(result.west, point[1]),
    south: Math.min(result.south, point[0]),
    east: Math.max(result.east, point[1]),
    north: Math.max(result.north, point[0])
  }), {
    west: Infinity,
    south: Infinity,
    east: -Infinity,
    north: -Infinity
  });
  map.fitBounds([
    [bounds.west, bounds.south],
    [bounds.east, bounds.north]
  ], { padding: 70, duration: 0 });
  routeStatus.textContent = `Línia ${data.route_id || ""} · esperant GPS`;
  turnDistance.textContent = "Esperant GPS";
  turnInstruction.textContent = routeTurns.length ? "Ruta carregada" : "Segueix la ruta";
  startGps();
}

function startGps() {
  if (!("geolocation" in navigator)) {
    routeStatus.textContent = "GPS no disponible · prem S per simular";
    return;
  }

  navigator.geolocation.watchPosition(
    (position) => {
      lastGpsPosition = position;
      lastGpsUpdate = Date.now();
    },
    (error) => {
      routeStatus.textContent = `GPS no disponible (${error.message}) · prem S per simular`;
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 10000 }
  );

  window.setInterval(() => {
    if (isSimulating) {
      simulatedProgress = Math.min(routeDistances[routeDistances.length - 1],
        simulatedProgress + 20 * 1000 / 3600);
      const position = positionAtDistance(simulatedProgress);
      setDriverPosition(
        position.lat,
        position.lng,
        bearingAtSegment(position.segmentIndex),
        simulatedProgress
      );
      routeStatus.textContent = simulatedProgress >= routeDistances[routeDistances.length - 1]
        ? "Simulador · final de ruta" : "Simulador actiu · 20 km/h";
    } else if (lastGpsPosition && lastGpsUpdate !== lastGpsTimestamp) {
      lastGpsTimestamp = lastGpsUpdate;
      usePosition(lastGpsPosition);
    }
  }, 1000);
}

map.on("load", () => {
  loadRoute().catch((error) => {
    routeStatus.textContent = error.message;
    turnDistance.textContent = "No s’ha pogut carregar la ruta";
    turnInstruction.textContent = "Comprova data/shapes.json";
  });
});

window.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "s"
    || event.target instanceof HTMLInputElement
    || event.target instanceof HTMLTextAreaElement) return;
  isSimulating = !isSimulating;
  if (isSimulating) {
    simulatedProgress = currentProgress;
    if (simulatedProgress >= routeDistances[routeDistances.length - 1]) simulatedProgress = 0;
    routeStatus.textContent = "Simulador actiu · 20 km/h";
  } else {
    routeStatus.textContent = "Simulador aturat · esperant GPS";
  }
});
