import { useContext } from 'react';
import { Navigate } from 'react-router-dom';
import AuthContext from '../context/AuthContext';
import WaitingRoomLoader from './loaders/WaitingRoomLoader';
import ConnectionErrorPage from './ConnectionErrorPage';

// Maps a role to its home route
const ROLE_HOME = {
    teacher: '/teacher-dashboard',
    student: '/student-dashboard',
    admin:   '/admin-dashboard',
    management: '/insights',
};

const isDev = import.meta.env.DEV;

const ProtectedRoute = ({ children, roles = [], allowNone = false }) => {
    const { user, loading, authError, retryAuth } = useContext(AuthContext);

    // While auth is being restored from localStorage, show the premium WaitingRoomLoader
    if (loading) {
        return <WaitingRoomLoader message="Loading..." subtitle="Signing you in" />;
    }

    // If a connection or server cold start error occurred during hydration, display the connection error page
    if (authError) {
        if (isDev) console.warn('[ProtectedRoute] Auth hydration failed:', authError);
        return <ConnectionErrorPage error={authError} onRetry={retryAuth} />;
    }


    // Not logged in → go to login
    if (!user) {
        return <Navigate to="/login" replace />;
    }

    // Role-selection page: redirect already-assigned users to their dashboard
    const userRole = (user.role || '').toLowerCase().trim();

    if (allowNone) {
        if (userRole !== 'none') {
            const redirectPath = ROLE_HOME[userRole] ?? '/login';
            return <Navigate to={redirectPath} replace />;
        }
        return children;
    }

    // Role not set yet → force role selection
    if (userRole === 'none') {
        return <Navigate to="/select-role" replace />;
    }

    // Wrong role → redirect to their correct dashboard
    const normalizedRoles = roles.map(r => r.toLowerCase().trim());
    if (normalizedRoles.length > 0 && !normalizedRoles.includes(userRole)) {
        const fallbackPath = ROLE_HOME[userRole] ?? '/login';
        if (isDev) console.warn(`[ProtectedRoute] Role mismatch. Required: [${roles.join(',')}], User has: "${user.role}". Redirecting to ${fallbackPath}`);
        return <Navigate to={fallbackPath} replace />;
    }

    return children;
};

export default ProtectedRoute;
