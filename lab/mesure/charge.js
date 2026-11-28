// Scénario k6 (plan §8.2-§8.3) : modèle OUVERT à débit d'arrivée constant ; λ = 2 000/30 ≈ 66,7 pages/s,
// puis 1,5 λ et recherche du point de rupture. NON VÉRIFIÉ ici : à exécuter depuis une machine distincte du banc.
import http from 'k6/http';
import { check } from 'k6';

const CIBLE = __ENV.CIBLE || 'https://reference.bni';
export const options = {
  discardResponseBodies: true,
  scenarios: {
    nominal: {
      executor: 'constant-arrival-rate',
      rate: 67,
      timeUnit: '1s',
      duration: '10m',
      preAllocatedVUs: 100,
      maxVUs: 400,
    },
    surcharge: {
      executor: 'constant-arrival-rate',
      rate: 100,
      timeUnit: '1s',
      duration: '10m',
      startTime: '11m',
      preAllocatedVUs: 150,
      maxVUs: 600,
    },
    rupture: {
      executor: 'ramping-arrival-rate',
      startRate: 100,
      timeUnit: '1s',
      stages: [{ target: 600, duration: '20m' }],
      startTime: '22m',
      preAllocatedVUs: 300,
      maxVUs: 2000,
    },
  },
  // Budgets du plan §8.1 (TDR §22.2).
  thresholds: {
    'http_req_duration{scenario:nominal}': ['p(95)<500'],
    'http_req_failed{scenario:nominal}': ['rate<0.005'],
  },
};
export default function () {
  check(http.get(`${CIBLE}/`), { 'statut 200': (r) => r.status === 200 });
}
