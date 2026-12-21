import axios from 'axios';

const API = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  timeout: Number(import.meta.env.VITE_API_TIMEOUT_MS || 12000),
  headers: {
    'Content-Type': 'application/json'
  }
});

let isRefreshing = false;
let failedQueue = [];

const processQueue = (error, token = null) => {
  failedQueue.forEach(prom => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

// Add token to requests
API.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Response interceptor for refresh token
API.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;

    if (error.response?.status === 401 && originalRequest && !originalRequest._retry) {
      const requestUrl = originalRequest.url || '';
      if (requestUrl.includes('/auth/login') || requestUrl.includes('/auth/refresh-token')) {
        return Promise.reject(error);
      }

      if (isRefreshing) {
        return new Promise(function(resolve, reject) {
          failedQueue.push({ resolve, reject });
        }).then(token => {
          originalRequest.headers.Authorization = 'Bearer ' + token;
          return API(originalRequest);
        }).catch(err => {
          return Promise.reject(err);
        });
      }

      originalRequest._retry = true;
      isRefreshing = true;

      const refreshToken = localStorage.getItem('refreshToken');
      if (!refreshToken) {
        isRefreshing = false;
        // Optionally, dispatch logout here if we had access to store
        return Promise.reject(error);
      }

      try {
        const { data } = await axios.post(`${API.defaults.baseURL}/auth/refresh-token`, { refreshToken });
        
        const newAccessToken = data.data.token;
        const newRefreshToken = data.data.refreshToken;
        
        localStorage.setItem('token', newAccessToken);
        localStorage.setItem('refreshToken', newRefreshToken);
        if (data.data.expiresAt) {
          localStorage.setItem('auth_expires_at', data.data.expiresAt);
        }
        if (data.data.refreshExpiresAt) {
          localStorage.setItem('auth_refresh_expires_at', data.data.refreshExpiresAt);
        }
        if (data.data.user) {
          localStorage.setItem('auth_user', JSON.stringify(data.data.user));
        }

        API.defaults.headers.common.Authorization = `Bearer ${newAccessToken}`;
        originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;

        processQueue(null, newAccessToken);
        
        return API(originalRequest);
      } catch (err) {
        processQueue(err, null);
        localStorage.removeItem('token');
        localStorage.removeItem('refreshToken');
        localStorage.removeItem('auth_user');
        localStorage.removeItem('auth_expires_at');
        localStorage.removeItem('auth_refresh_expires_at');
        window.location.href = '/login';
        return Promise.reject(err);
      } finally {
        isRefreshing = false;
      }
    }

    return Promise.reject(error);
  }
);

// Auth API
export const authAPI = {
  login: (data) => API.post('/auth/login', data),
  register: (data) => API.post('/auth/register', data),
  logout: () => API.post('/auth/logout'),
  getProfile: () => API.get('/users/profile'),
  updateProfile: (data) => API.put('/users/profile', data),
  forgotPassword: (email) => API.post('/auth/forgot-password', { email }),
  resetPassword: (token, password) => API.put(`/auth/reset-password/${token}`, { password })
};

// Events API
export const eventsAPI = {
  getEvents: (params, config = {}) => API.get('/events', { params, ...config }),
  getEventById: (id, config = {}) => API.get(`/events/${id}`, config),
  createBundle: (data) => API.post('/events/bundle', data),
  update: (id, data) => API.put(`/events/${id}`, data),
  delete: (id) => API.delete(`/events/${id}`)
};

export const companiesAPI = {
  getAll: (params = {}) => API.get('/companies', { params }),
  getById: (id, config = {}) => API.get(`/companies/${encodeURIComponent(id)}`, config),
  create: (data) => API.post('/companies', data),
  update: (id, data) => API.put(`/companies/${id}`, data)
};

// Tickets API
export const ticketsAPI = {
  getAll: (params, config = {}) => API.get('/tickets', { params, ...config }),
  getById: (id, config = {}) => API.get(`/tickets/${id}`, config),
  create: (data) => API.post('/tickets', data),
  update: (id, data) => API.put(`/tickets/${id}`, data),
  delete: (id) => API.delete(`/tickets/${id}`)
};

// Bookings API
export const bookingsAPI = {
  create: (data, waitingRoomToken = '') => API.post('/bookings', data, {
    headers: waitingRoomToken ? { 'x-waiting-room-token': waitingRoomToken } : {}
  }),
  getAll: () => API.get('/bookings'),
  getById: (id) => API.get(`/bookings/${id}`),
  cancel: (id) => API.put(`/bookings/${id}/cancel`),
  getPasses: (id) => API.get(`/bookings/${id}/passes`),
  // Pass images sit behind auth, so they are fetched as blobs instead of plain <img src>.
  getPassQr: (id, passId) => API.get(`/bookings/${id}/passes/${passId}/qr.png`, { responseType: 'blob' }),
  requestRefund: (id, reason) => API.post(`/bookings/${id}/refund-request`, { reason }),
  previewPromotion: (data) => API.post('/bookings/promotions/preview', data)
};

export const waitingRoomAPI = {
  join: (data) => API.post('/waiting-room/join', data),
  getStatus: (entryToken) => API.get(`/waiting-room/${encodeURIComponent(entryToken)}/status`)
};

export const notificationsAPI = {
  subscribe: (email, locale = 'en') => API.post('/notifications/subscribe', {
    email,
    locale,
    source: 'website-home'
  }),
  getPreferences: () => API.get('/notifications/preferences'),
  updatePreferences: (data) => API.put('/notifications/preferences', data),
  unsubscribe: (email, token) => API.post('/notifications/unsubscribe', { email, token })
};

export const promotionsAPI = {
  list: () => API.get('/bookings/promotions'),
  create: (data) => API.post('/bookings/promotions', data)
};

// Users API
export const usersAPI = {
  getProfile: () => API.get('/users/profile'),
  updateProfile: (data) => API.put('/users/profile', data)
};

// Payment API
export const paymentAPI = {
  createSession: (data) => API.post('/payment/session', data),
  processPayment: (data) => API.post('/payment/process', data),
  getPaymentStatus: (bookingId) => API.get(`/payment/${bookingId}`)
};

// Admin API
export const adminAPI = {
  getStats: () => API.get('/admin/stats'),
  getBookings: () => API.get('/admin/bookings'),
  updatePaymentStatus: (bookingId, status) =>
    API.put(`/admin/bookings/${bookingId}/payment`, { paymentStatus: status }),
  updateRefundRequest: (bookingId, status, reason = '') =>
    API.put(`/admin/bookings/${bookingId}/refund-request`, { status, reason }),
  getGatewayStatus: () => API.get('/admin/gateway/status'),
  getUsers: () => API.get('/admin/users'),
  updateUserRole: (userId, role) => API.put(`/admin/users/${userId}/role`, { role })
};

export const uploadAPI = {
  uploadImage: (file) => {
    const formData = new FormData();
    formData.append('image', file);
    return API.post('/upload/image', formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      }
    });
  }
};

export default API;
